// Queue for fetching BSR/Date for viewer
const fetchQueue = [];
let activeRequests = 0;
const MAX_CONCURRENT_REQUESTS = 15;
const DELAY_BETWEEN_BATCHES = 100;

// Active scraping state
let isActiveScraping = false;

// --- Message Listener ---
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    switch (message.action) {
        case 'COLLECT_PAGE_DATA':
            collectPageDataWhenReady();
            break;
        case 'DOWNLOAD_SCRAPED_DATA':
            downloadScrapedData(message.items, message.totalPages, message.isPartial || false, message.startPage || 1);
            break;
        case 'PREPARE_BATCH':
            prepareBatch(message.batchSize);
            break;
        case 'SHOW_TOAST':
            showBatchStatus(message.message, -1);
            setTimeout(() => {
                if (batchStatusToast && batchStatusToast.textContent.includes(message.message)) {
                    batchStatusToast.remove();
                    batchStatusToast = null;
                }
            }, 3000);
            break;
    }
});

// Wait for all BSR data to load, then collect
async function collectPageDataWhenReady() {
    console.log('[Content] Waiting for BSR data to load...');
    isActiveScraping = true;

    // First, make sure the viewer has initialized
    initViewer();

    // Wait for all BSR elements to finish loading (max 3 minutes for large batches)
    const maxWait = 180000;
    const checkInterval = 1000;
    let waited = 0;

    while (waited < maxWait) {
        await new Promise(resolve => setTimeout(resolve, checkInterval));
        waited += checkInterval;

        // Check if there are still loading elements
        const loadingElements = document.querySelectorAll('.bsr-extension-loading');
        const totalElements = document.querySelectorAll('.bsr-extension-info').length;

        if (batchStatusToast) {
            const pending = loadingElements.length + fetchQueue.length + activeRequests;
            const percentage = totalElements > 0 ? Math.round(((totalElements - pending) / totalElements) * 100) : 0;
            showBatchStatus(`Scraping BSR/Dates... (${totalElements - pending}/${totalElements})`, percentage);
        }

        console.log(`[Content] Loading: ${loadingElements.length}/${totalElements} items still loading...`);

        if (loadingElements.length === 0 && totalElements > 0 && fetchQueue.length === 0 && activeRequests === 0) {
            console.log('[Content] All BSR data loaded!');
            break;
        }
    }

    // Small extra delay to ensure DOM is updated
    await new Promise(resolve => setTimeout(resolve, 500));

    if (batchStatusToast) {
        showBatchStatus(`Collection Complete! Sending data...`, 100);
        setTimeout(() => batchStatusToast.remove(), 2000);
    }

    // Now collect all the data from the page
    collectPageData();
}

function collectPageData() {
    try {
        console.log('[Content] Collecting page data...');
        if (batchStatusToast) showBatchStatus("Collecting data...", 100);

        const results = document.querySelectorAll('[data-component-type="s-search-result"]');
        const items = [];

        results.forEach(result => {
            try {
                const link = result.querySelector('a.a-link-normal.s-no-outline');
                if (!link) return;

                const itemUrl = link.href;
                const title = result.querySelector('h2 span')?.innerText || 'Unknown Title';
                const price = result.querySelector('.a-price .a-offscreen')?.innerText || 'N/A';

                // Image extraction
                const imgEl = result.querySelector('img.s-image');
                let image = 'N/A';
                if (imgEl) {
                    image = imgEl.getAttribute('src') || imgEl.getAttribute('data-src');
                    const srcset = imgEl.getAttribute('srcset') || imgEl.getAttribute('data-srcset');
                    if (srcset) {
                        const sources = srcset.split(',').map(s => s.trim().split(' '));
                        if (sources.length > 0) {
                            image = sources[sources.length - 1][0];
                        }
                    }
                    if (image && image.includes('transparent-pixel')) {
                        image = imgEl.getAttribute('data-image-source-density') || imgEl.getAttribute('data-src');
                    }
                }

                // Sales text extraction
                const salesText = result.innerText.match(/(\d+[+.]?\s*(?:bought in past month|mal im letzten Monat gekauft|im letzten Monat))/i);
                const salesLastMonth = salesText ? salesText[1] : 'N/A';

                // GET BSR AND DATE FROM THE INJECTED VIEWER ELEMENTS!
                const bsrElement = result.querySelector('.bsr-injection-target .bsr-extension-info');
                let bsr = 'N/A';
                let dateAdded = 'N/A';

                if (bsrElement && !bsrElement.classList.contains('bsr-extension-loading') && !bsrElement.classList.contains('bsr-extension-error')) {
                    // Parse the BSR from the injected content
                    const bsrText = bsrElement.innerText || bsrElement.textContent;
                    const bsrMatch = bsrText.match(/BSR:\s*(.+)/i);
                    const dateMatch = bsrText.match(/Date:\s*(.+)/i);

                    if (bsrMatch) bsr = bsrMatch[1].trim();
                    if (dateMatch) dateAdded = dateMatch[1].trim();
                }

                items.push({
                    url: itemUrl,
                    title,
                    brand: "Unknown Brand",
                    price,
                    image,
                    salesLastMonth,
                    bsr,
                    dateAdded
                });
            } catch (innerErr) {
                console.warn('[Content] Error processing item:', innerErr);
            }
        });

        console.log(`[Content] Collected ${items.length} items from page`);
        if (batchStatusToast) showBatchStatus(`Collected ${items.length} items! Moving to next batch...`, 100);

        // Send items to background script
        chrome.runtime.sendMessage({
            action: 'PAGE_DATA_COLLECTED',
            items: items
        });
    } catch (e) {
        console.error('[Content] Critical error in collectPageData:', e);
        if (batchStatusToast) showBatchStatus(`Error collecting data: ${e.message}`, 0);
        // Try to save what we have or notify background of error
        chrome.runtime.sendMessage({
            action: 'SCRAPE_ERROR',
            error: `Content script critical error: ${e.message}`
        });
    }
}

// Download the scraped data as JSON
function downloadScrapedData(items, totalPages, isPartial = false, startPage = 1) {
    console.log(`[Content] Downloading ${items.length} items... (partial: ${isPartial}, pages: ${startPage}-${totalPages})`);

    const formattedData = transformData(items, totalPages, isPartial, startPage);

    const json = JSON.stringify(formattedData, null, 2);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const prefix = isPartial ? 'amazon_partial_' : 'amazon_scrape_';
    const pageInfo = `p${startPage}-${totalPages}`;
    a.download = `${prefix}${new Date().toISOString().slice(0, 10)}_${pageInfo}_${items.length}items.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

function transformData(items, totalPages, isPartial = false, startPage = 1) {
    const groupedData = {};

    items.forEach(item => {
        const brand = item.brand || "Unknown Brand";

        if (!groupedData[brand]) {
            groupedData[brand] = { products: [] };
        }

        groupedData[brand].products.push({
            asin: item.url.match(/\/dp\/([A-Z0-9]{10})/)?.[1] || null,
            title: item.title,
            brand: brand,
            image_url: item.image,
            image_url_clean: item.image,
            bullet_point_1: null,
            bullet_point_2: null,
            description: "Not available",
            product_url: item.url,
            bsr: item.bsr === 'N/A' ? null : parseInt(item.bsr.replace(/[^0-9]/g, '')),
            publish_date: item.dateAdded === 'N/A' ? null : item.dateAdded,
            rating_value: null,
            rating_count: null,
            price: item.price === 'N/A' ? null : parseFloat(item.price.replace(/[^0-9,.]/g, '').replace(',', '.')),
            sales_badge: item.salesLastMonth === 'N/A' ? "Not available" : item.salesLastMonth,
            last_seen: new Date().toISOString(),
            first_seen: new Date().toISOString()
        });
    });

    return {
        timestamp: new Date().toISOString(),
        totalProducts: items.length,
        isPartialData: isPartial,
        startPage: startPage,
        lastSuccessfulPage: totalPages,
        data: groupedData
    };
}

// --- BSR Viewer Logic (fetches BSR/Date and injects into search results) ---

function parseAmazonDate(doc) {
    const selectors = [
        '#detailBullets_feature_div .a-list-item',
        '#productDetails_detailBullets_sections1 tr',
        '#prodDetails tr'
    ];

    const patterns = [
        /Date First Available\s*:\s*(.*)/i,
        /Im Angebot von Amazon.de seit\s*:\s*(.*)/i,
        /Erstveröffentlichungsdatum\s*:\s*(.*)/i,
        /Verfügbar seit\s*:\s*(.*)/i,
        /Originalveröffentlichung\s*:\s*(.*)/i,
        /Herausgeber\s*:\s*.*\((\w+\s+\d{1,2},\s+\d{4})\)/i // For books, e.g. "Publisher : ... (June 1, 2021)"
    ];

    for (const selector of selectors) {
        const elements = doc.querySelectorAll(selector);
        for (const el of elements) {
            const text = el.innerText;
            for (const pattern of patterns) {
                const match = text.match(pattern);
                if (match && match[1]) {
                    let dateStr = match[1].trim();
                    // Clean up some common extra text
                    dateStr = dateStr.replace(/im Handel\s*/i, '');
                    return normalizeDate(dateStr);
                }
            }
        }
    }

    // Fallback search in the whole body text
    const bodyText = doc.body.textContent;
    const fallbackPatterns = [
        /(?:Date First Available|Im Angebot von Amazon.de seit|Verfügbar seit|Am Amazon.de seit)[\s:]{1,5}([\w\s.,\d]{5,25})/i
    ];

    for (const pattern of fallbackPatterns) {
        const match = bodyText.match(pattern);
        if (match && match[1]) {
            return normalizeDate(match[1].trim());
        }
    }

    return 'N/A';
}

function normalizeDate(dateStr) {
    if (!dateStr || dateStr === 'N/A') return 'N/A';

    // German month names to English
    const germanMonths = {
        'Januar': 'January', 'Februar': 'February', 'März': 'March', 'April': 'April', 'Mai': 'May', 'Juni': 'June',
        'Juli': 'July', 'August': 'August', 'September': 'September', 'Oktober': 'October', 'November': 'November', 'Dezember': 'December',
        'Jan.': 'Jan', 'Feb.': 'Feb', 'Mär.': 'Mar', 'Apr.': 'Apr', 'Jun.': 'Jun', 'Jul.': 'Jul', 'Aug.': 'Aug', 'Sep.': 'Sep', 'Okt.': 'Oct', 'Nov.': 'Nov', 'Dez.': 'Dec'
    };

    // Replace German month names
    for (const [de, en] of Object.entries(germanMonths)) {
        dateStr = dateStr.replace(new RegExp(de, 'i'), en);
    }
    
    // Attempt to create a Date object
    const date = new Date(dateStr);

    // If the date is valid, format it to DD.MM.YYYY
    if (!isNaN(date.getTime())) {
        const day = String(date.getDate()).padStart(2, '0');
        const month = String(date.getMonth() + 1).padStart(2, '0');
        const year = date.getFullYear();
        // Check for plausible year, Amazon didn't exist before 1994
        if (year < 1994) return 'N/A';
        return `${day}.${month}.${year}`;
    }

    // Handle formats like "1. Januar 2023" or "1. Jan 2023" manually if Date() failed
    const manualMatch = dateStr.match(/(\d{1,2})\.?\s*([a-zA-Z]+)\.?\s*(\d{4})/);
    if (manualMatch) {
         const day = String(manualMatch[1]).padStart(2, '0');
         const monthStr = manualMatch[2];
         const year = manualMatch[3];
         const month = String(new Date(Date.parse(monthStr +" 1, 2012")).getMonth()+1).padStart(2, '0');
         if (year < 1994) return 'N/A';
         return `${day}.${month}.${year}`;
    }

    // Return original string if all else fails, but cleaned
    return dateStr.replace(/[.,]$/, '');
}

function parseDetails(doc) {
    let bsr = 'N/A';
    let dateAdded = parseAmazonDate(doc);

    const bodyText = doc.body.textContent;

    // Strategy 1: German format "Nr. X in Category"
    const germanBsrRegex = /Nr\.\s*([\d.]+)\s+in\s+/i;
    const germanBsrMatch = bodyText.match(germanBsrRegex);
    if (germanBsrMatch) {
        bsr = 'Nr. ' + germanBsrMatch[1].trim();
    }

    // Strategy 2: General BSR regex
    if (bsr === 'N/A') {
        const bsrRegex = /(?:Best Sellers Rank|Bestseller-Rang|Amazon Bestseller-Rang)[\s\S]{0,150}?(?:#|Nr\.?|N\.|No\.)?\s*([\d.,]+)/i;
        const bsrMatch = bodyText.match(bsrRegex);
        if (bsrMatch) {
            bsr = '#' + bsrMatch[1].trim();
        }
    }

    // Strategy 3: "Rang X in"
    if (bsr === 'N/A') {
        const rankRegex = /Rang\s*([\d.,]+)\s+in/i;
        const rankMatch = bodyText.match(rankRegex);
        if (rankMatch) {
            bsr = '#' + rankMatch[1].trim();
        }
    }

    // Strategy 4: DOM selectors
    if (bsr === 'N/A') {
        const selectors = [
            '#detailBulletsWrapper_feature_div',
            '#productDetails_detailBullets_sections1',
            '.zg_hrsr_rank',
            '#SalesRank',
            '[id*="SalesRank"]',
            '[data-csa-c-slot-id="detailBullets"]'
        ];

        for (const selector of selectors) {
            const el = doc.querySelector(selector);
            if (el) {
                const text = el.textContent;
                const match = text.match(/(?:Nr\.|#)\s*([\d.,]+)/i);
                if (match) {
                    bsr = '#' + match[1].trim().replace(/\./g, ',');
                    break;
                }
            }
        }
    }

    // Strategy 5: Search list items for BSR
    if (bsr === 'N/A') {
        const detailItems = doc.querySelectorAll('li, tr, span');
        for (const item of detailItems) {
            const text = item.textContent;
            if (/Bestseller-Rang|Best Sellers Rank|Amazon.*Rang/i.test(text)) {
                const numMatch = text.match(/(?:Nr\.|#)?\s*([\d.,]+)\s+(?:in|für)/i);
                if (numMatch) {
                    bsr = '#' + numMatch[1].trim();
                    break;
                }
            }
        }
    }

    if (bsr === 'N/A' && dateAdded === 'N/A') return null;
    return { bsr, dateAdded };
}

function initViewer() {
    const results = document.querySelectorAll('[data-component-type="s-search-result"]');
    results.forEach(result => {
        const link = result.querySelector('a.a-link-normal.s-no-outline');
        if (!link) return;

        const url = link.href;
        const infoContainer = result.querySelector('.s-title-instructions-style') || result.querySelector('.a-section.a-spacing-none.a-spacing-top-small');

        if (infoContainer) {
            let target = result.querySelector('.bsr-injection-target');
            if (!target) {
                target = document.createElement('div');
                target.className = 'bsr-injection-target';
                infoContainer.parentNode.insertBefore(target, infoContainer.nextSibling);
                addToQueue(url, target);
            }
        }
    });
}

initViewer();

function processQueue() {
    if (fetchQueue.length === 0) return;
    while (activeRequests < MAX_CONCURRENT_REQUESTS && fetchQueue.length > 0) {
        const { url, element } = fetchQueue.shift();
        activeRequests++;
        const stagger = Math.random() * 100;
        setTimeout(() => {
            fetchProductDetailsForViewer(url)
                .then(data => {
                    if (data) displayData(element, data);
                    else displayError(element, 'No Data');
                })
                .catch((err) => displayError(element, err.message))
                .finally(() => {
                    activeRequests--;
                    setTimeout(processQueue, DELAY_BETWEEN_BATCHES);
                });
        }, stagger);
    }
}

function addToQueue(url, element) {
    if (element.querySelector('.bsr-extension-info')) return;
    const loadingDiv = document.createElement('div');
    loadingDiv.className = 'bsr-extension-info bsr-extension-loading';
    loadingDiv.textContent = 'Loading...';
    element.appendChild(loadingDiv);
    fetchQueue.push({ url, element: loadingDiv });
    processQueue();
}

async function fetchProductDetailsForViewer(url) {
    try {
        console.log('[BSR Viewer] Fetching:', url);
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 10000); // 10 second timeout per request

        const response = await fetch(url, { signal: controller.signal });
        clearTimeout(timeoutId);

        if (!response.ok) {
            console.log('[BSR Viewer] HTTP error:', response.status);
            throw new Error(`HTTP ${response.status}`);
        }
        const text = await response.text();
        if (text.includes('api-services-support@amazon.com')) {
            console.log('[BSR Viewer] CAPTCHA detected!');
            throw new Error('CAPTCHA');
        }
        const parser = new DOMParser();
        const doc = parser.parseFromString(text, 'text/html');
        const result = parseDetails(doc);
        console.log('[BSR Viewer] Parsed result:', result);
        return result;
    } catch (error) {
        console.error('[BSR Viewer] Fetch error:', error);
        return null;
    }
}

function displayData(element, data) {
    element.classList.remove('bsr-extension-loading');
    element.innerHTML = `
        <div style="font-weight: bold; color: #333;">BSR: <span style="color: #c45500;">${data.bsr}</span></div>
        <div style="font-size: 11px; color: #555;">Date: ${data.dateAdded}</div>
    `;
}

function displayError(element, msg) {
    element.classList.remove('bsr-extension-loading');
    element.classList.add('bsr-extension-error');
    element.textContent = msg || 'N/A';
}

const observer = new MutationObserver((mutations) => {
    let shouldInit = false;
    for (const mutation of mutations) {
        if (mutation.addedNodes.length) {
            shouldInit = true;
            break;
        }
    }
    if (shouldInit) initViewer();
});

observer.observe(document.body, { childList: true, subtree: true });

// --- Integrated Batch Loading Logic ---

let batchStatusToast = null;

function showBatchStatus(msg, progress = -1) {
    if (!batchStatusToast) {
        batchStatusToast = document.createElement('div');
        batchStatusToast.id = 'bsr-batch-status';
        batchStatusToast.style.cssText = `
            position: fixed;
            bottom: 20px;
            right: 20px;
            background: #232f3e;
            color: white;
            padding: 12px 20px;
            border-radius: 4px;
            box-shadow: 0 4px 12px rgba(0,0,0,0.3);
            z-index: 99999;
            font-family: Arial, sans-serif;
            font-size: 13px;
            display: flex;
            align-items: center;
            gap: 10px;
        `;
        document.body.appendChild(batchStatusToast);
    }

    let progressHtml = '';
    if (progress >= 0) {
        progressHtml = `
            <div style="width: 100px; height: 6px; background: rgba(255,255,255,0.2); border-radius: 3px; overflow: hidden;">
                <div style="width: ${progress}%; height: 100%; background: #00c853; transition: width 0.3s;"></div>
            </div>
        `;
    }

    batchStatusToast.innerHTML = `<span>${msg}</span>${progressHtml}`;
}

async function prepareBatch(batchSize) {
    batchSize = parseInt(batchSize) || 1;
    console.log(`[Content] Preparing batch of size ${batchSize}`);
    if (batchSize <= 1) {
        // No extra pages needed, just collect
        collectPageDataWhenReady();
        return;
    }

    showBatchStatus(`Loading ${batchSize} pages...`, 0);

    const mainSlot = document.querySelector('.s-main-slot');
    if (!mainSlot) {
        console.error('[Content] Main slot not found');
        collectPageDataWhenReady(); // Try anyway
        return;
    }

    // Determine current page
    const urlParams = new URLSearchParams(window.location.search);
    let currentPage = parseInt(urlParams.get('page')) || 1;
    let baseUrl = window.location.href;

    // Clean URL
    if (baseUrl.includes('&page=')) {
        baseUrl = baseUrl.replace(/&page=\d+/, '');
    } else if (baseUrl.includes('?page=')) {
        baseUrl = baseUrl.replace(/\?page=\d+/, '');
    }

    const separator = baseUrl.includes('?') ? '&' : '?';
    const pagesToLoad = batchSize - 1; // We already have page 1
    
    // Create task list
    const tasks = [];
    for (let i = 1; i <= pagesToLoad; i++) {
        tasks.push({
            page: currentPage + i,
            url: `${baseUrl}${separator}page=${currentPage + i}`
        });
    }

    // Process in chunks to speed up loading (Parallel fetching)
    // Concurrency of 5 is a good balance between speed and avoiding blocks
    const CONCURRENCY = 5; 
    let loadedPages = 0;

    for (let i = 0; i < tasks.length; i += CONCURRENCY) {
        const chunk = tasks.slice(i, i + CONCURRENCY);
        
        showBatchStatus(`Fetching pages ${chunk[0].page}-${chunk[chunk.length-1].page}...`, Math.round(((loadedPages) / pagesToLoad) * 100));

        // Fetch chunk in parallel
        const results = await Promise.all(chunk.map(task => fetchPageHtml(task.url, task.page)));

        // Process results sequentially to maintain DOM order
        for (const res of results) {
            if (!res.success) {
                console.error(`[Content] Failed to load page ${res.page}:`, res.error);
                // Add error placeholder so user knows
                const errDiv = document.createElement('div');
                errDiv.className = 's-result-item s-widget-spacing-small';
                errDiv.style.cssText = 'text-align: center; padding: 20px; color: #d00; background: #fff0f0; margin: 10px 0; border: 1px solid #fcc;';
                errDiv.innerHTML = `<strong>Failed to load Page ${res.page}</strong><br><small>${res.error.message || 'Network Error'}</small>`;
                mainSlot.appendChild(errDiv);
                continue;
            }

            // Extract items
            const newItems = res.doc.querySelectorAll('.s-main-slot [data-component-type="s-search-result"]');

            if (newItems.length === 0) {
                console.log(`[Content] No items on page ${res.page}. Stopping batch?`);
                // If it's a captcha, we might want to stop completely, but for now just show empty
                const emptyDiv = document.createElement('div');
                emptyDiv.innerHTML = `<div style="text-align: center; padding: 10px; color: #666;">No items found on Page ${res.page}</div>`;
                mainSlot.appendChild(emptyDiv);
                continue;
            }

            // Append Separator
            const separatorDiv = document.createElement('div');
            separatorDiv.className = 's-result-item s-widget-spacing-small';
            separatorDiv.innerHTML = `<div style="text-align: center; padding: 10px; font-weight: bold; background: #f0f2f5; color: #555; margin: 10px 0;">--- Page ${res.page} ---</div>`;
            mainSlot.appendChild(separatorDiv);

            // Append Items
            newItems.forEach(item => {
                const importedNode = document.importNode(item, true);
                mainSlot.appendChild(importedNode);
            });

            loadedPages++;
        }
        
        // Initialize viewer for new items
        initViewer();

        // Small delay between chunks to be nice to server
        await new Promise(r => setTimeout(r, 800));
    }

    showBatchStatus(`Processing data...`, 100);

    // Safety delay to ensure DOM updates and queue population
    await new Promise(r => setTimeout(r, 1000));

    // Now trigger the standard collection logic, which waits for BSR
    collectPageDataWhenReady();
}

async function fetchPageHtml(url, page) {
    try {
        const controller = new AbortController();
        // 15 second timeout per page
        const timeoutId = setTimeout(() => controller.abort(), 15000);
        
        const response = await fetch(url, { signal: controller.signal });
        clearTimeout(timeoutId);

        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        
        const text = await response.text();
        
        // Basic bot check detection
        if (text.includes('api-services-support@amazon.com') || text.includes('Type the characters you see below')) {
             throw new Error("Amazon CAPTCHA/Block detected");
        }

        const parser = new DOMParser();
        const doc = parser.parseFromString(text, 'text/html');
        return { page, doc, success: true };
    } catch (e) {
        return { page, success: false, error: e };
    }
}
