// Background script to coordinate active scraping across search result pages
let scrapeState = {
    isActive: false,
    isPaused: false,
    startPage: 1,
    endPage: 1,
    currentPage: 1,
    batchSize: 1,
    searchUrl: '',
    scrapedItems: [],
    tabId: null,
    lastError: null
};

// Helper to restore state reliably
function restoreState() {
    return new Promise((resolve) => {
        chrome.storage.local.get(['scrapeState'], (result) => {
            if (result.scrapeState) {
                const oldState = result.scrapeState;
                scrapeState = { ...scrapeState, ...oldState };

                // Ensure numbers are numbers
                scrapeState.startPage = Number(scrapeState.startPage);
                scrapeState.endPage = Number(scrapeState.endPage);
                scrapeState.currentPage = Number(scrapeState.currentPage);
                scrapeState.batchSize = Number(scrapeState.batchSize);
            }
            resolve(scrapeState);
        });
    });
}

// Initial restoration on script load
restoreState().then(() => {
    console.log('[Background] Initial state load complete.', scrapeState.isActive ? 'Active' : 'Inactive');
});

// Listen for messages
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    const handleMessage = async () => {
        if (message.action !== 'GET_SCRAPE_STATE') {
            await restoreState();
        }

        switch (message.action) {
            case 'START_ACTIVE_SCRAPE':
                startActiveScrape(message.startPage, message.endPage, message.tabId, message.url, message.batchSize);
                break;
            case 'BATCH_READY':
                // Content script has finished loading the batch of pages, now we collect
                chrome.tabs.sendMessage(sender.tab.id, { action: 'COLLECT_PAGE_DATA' });
                break;
            case 'PAGE_DATA_COLLECTED':
                handlePageDataCollected(message.items, sender.tab.id);
                break;
            case 'GET_SCRAPE_STATE':
                await restoreState();
                sendResponse(scrapeState);
                break;
            case 'STOP_SCRAPE':
                stopScrape();
                break;
            case 'PAUSE_SCRAPE':
                pauseScrape();
                break;
            case 'RESUME_SCRAPE':
                resumeScrape();
                break;
            case 'RESUME_FROM_PAGE':
                resumeFromPage(message.tabId, message.url);
                break;
            case 'DOWNLOAD_CURRENT':
                downloadCurrentData();
                break;
            case 'DOWNLOAD_RECOVERY':
                downloadRecoveryData();
                break;
            case 'CLEAR_RECOVERY':
                clearRecoveryData();
                break;
        }
    };

    handleMessage();

    if (message.action === 'GET_SCRAPE_STATE') {
        return true;
    }
});

async function startActiveScrape(startPage, endPage, tabId, url, batchSize = 1) {
    // Clean the URL to get base search URL (remove page parameter)
    let baseUrl = url.replace(/[&?]page=\d+/, '');

    scrapeState = {
        isActive: true,
        isPaused: false,
        startPage: Number(startPage),
        endPage: Number(endPage),
        currentPage: Number(startPage),
        batchSize: Number(batchSize),
        searchUrl: baseUrl,
        scrapedItems: [],
        tabId: tabId,
        lastError: null
    };

    await chrome.storage.local.set({ scrapeState });

    const totalPages = endPage - startPage + 1;
    broadcastStatus(`Starting scrape: Page ${startPage} to ${endPage} (${totalPages} pages)...`, 5, 0);
    console.log(`[Background] Starting active scrape from page ${startPage} to ${endPage}, URL: ${baseUrl}`);

    // Navigate to start page if not page 1
    if (startPage > 1) {
        let startUrl = baseUrl;
        if (startUrl.includes('?')) {
            startUrl += `&page=${startPage}`;
        } else {
            startUrl += `?page=${startPage}`;
        }
        chrome.tabs.update(tabId, { url: startUrl });
    } else {
        // Already on page 1, just collect data
        setTimeout(() => {
            // Already on page 1, start the batch process
            chrome.tabs.sendMessage(tabId, {
                action: 'PREPARE_BATCH',
                batchSize: scrapeState.batchSize
            });
        }, 1000);
    }
}

async function resumeFromPage(tabId, url) {
    // Resume from where we left off, keeping existing data
    let baseUrl = url.replace(/[&?]page=\d+/, '');

    // Update state with new tab info but keep existing data
    const nextPage = scrapeState.currentPage + 1;

    scrapeState.isActive = true;
    scrapeState.isPaused = false;
    scrapeState.tabId = tabId;
    scrapeState.searchUrl = baseUrl;
    scrapeState.currentPage = nextPage;

    await chrome.storage.local.set({ scrapeState });

    const totalPages = scrapeState.endPage - scrapeState.startPage + 1;
    const currentPageNum = nextPage - scrapeState.startPage + 1;

    broadcastStatus(`Resuming from page ${nextPage} (${currentPageNum}/${totalPages})...`,
        Math.round((currentPageNum / totalPages) * 100),
        scrapeState.scrapedItems.length);

    console.log(`[Background] Resuming scrape from page ${nextPage}, have ${scrapeState.scrapedItems.length} items`);

    // Navigate to the next page
    let nextUrl = baseUrl;
    if (nextUrl.includes('?')) {
        nextUrl += `&page=${nextPage}`;
    } else {
        nextUrl += `?page=${nextPage}`;
    }

    chrome.tabs.update(tabId, { url: nextUrl });
}

async function handlePageDataCollected(items, tabId) {
    // Ensure we have the latest state before processing
    await restoreState();

    console.log(`[Background] Received ${items.length} items from page ${scrapeState.currentPage}`);

    // Add items to our collection
    scrapeState.scrapedItems.push(...items);

    const totalPages = scrapeState.endPage - scrapeState.startPage + 1;
    const currentPageNum = scrapeState.currentPage - scrapeState.startPage + 1;
    const progress = Math.round((currentPageNum / totalPages) * 100);

    broadcastStatus(
        `Page ${scrapeState.currentPage} (${currentPageNum}/${totalPages}) done. Total: ${scrapeState.scrapedItems.length} items`,
        progress,
        scrapeState.scrapedItems.length
    );

    // Save state after each page (safety measure!)
    await chrome.storage.local.set({ scrapeState });
    console.log(`[Background] Saved state with ${scrapeState.scrapedItems.length} items at page ${scrapeState.currentPage}`);

    // Check if paused
    if (scrapeState.isPaused) {
        broadcastStatus(`Paused at page ${scrapeState.currentPage}. ${scrapeState.scrapedItems.length} items collected.`, progress, scrapeState.scrapedItems.length);
        chrome.runtime.sendMessage({ action: 'SCRAPE_PAUSED', status: 'Paused' }).catch(() => { });
        return;
    }

    // Check if stopped
    if (!scrapeState.isActive) {
        return;
    }

    // Ensure numbers
    scrapeState.currentPage = Number(scrapeState.currentPage);
    scrapeState.endPage = Number(scrapeState.endPage);
    scrapeState.batchSize = Number(scrapeState.batchSize) || 1;

    console.log(`[Background] Logic Check: Current=${scrapeState.currentPage}, End=${scrapeState.endPage}, Batch=${scrapeState.batchSize}`);

    if (scrapeState.currentPage < scrapeState.endPage) {
        // Calculate next page
        const nextPage = scrapeState.currentPage + scrapeState.batchSize;

        // Check if we exhausted the range
        const lastCoveredPage = scrapeState.currentPage + scrapeState.batchSize - 1;

        if (lastCoveredPage >= scrapeState.endPage) {
            console.log(`[Background] Batch covered up to ${lastCoveredPage}, which meets/exceeds endPage ${scrapeState.endPage}. Finishing.`);
            finishScraping(tabId);
            return;
        }

        // Otherwise, move to next batch start
        scrapeState.currentPage = nextPage;

        console.log(`[Background] updated currentPage to ${scrapeState.currentPage}`);

        // SAVE STATE NOW
        await chrome.storage.local.set({ scrapeState });

        // Construct next page URL
        let nextUrl = scrapeState.searchUrl;
        if (nextUrl.includes('?')) {
            nextUrl += `&page=${scrapeState.currentPage}`;
        } else {
            nextUrl += `?page=${scrapeState.currentPage}`;
        }

        const nextPageNum = scrapeState.currentPage - scrapeState.startPage + 1;

        console.log(`[Background] Navigating to page ${scrapeState.currentPage}: ${nextUrl}`);
        broadcastStatus(`Navigating to page ${scrapeState.currentPage}...`, progress, scrapeState.scrapedItems.length);

        // Notify user via content script toast
        chrome.tabs.sendMessage(tabId, {
            action: 'SHOW_TOAST',
            message: `Batch Complete! Navigating to Page ${scrapeState.currentPage}...`
        }).catch(() => { });

        // Short delay to let the toast show
        setTimeout(() => {
            try {
                chrome.tabs.update(tabId, { url: nextUrl });
            } catch (error) {
                console.error('[Background] Navigation error:', error);
                scrapeState.lastError = error.message;
                chrome.storage.local.set({ scrapeState });
                broadcastError(`Navigation error: ${error.message}`);
            }
        }, 1500);

    } else {
        // All pages done!
        finishScraping(tabId);
    }
}

async function finishScraping(tabId) {
    scrapeState.isActive = false;
    await chrome.storage.local.set({ scrapeState });

    console.log(`[Background] Scraping complete! ${scrapeState.scrapedItems.length} items collected`);
    broadcastStatus(`Complete! ${scrapeState.scrapedItems.length} items scraped from pages ${scrapeState.startPage}-${scrapeState.endPage}. Downloading...`, 100, scrapeState.scrapedItems.length);

    // Send the data to content script for download
    chrome.tabs.sendMessage(tabId, {
        action: 'DOWNLOAD_SCRAPED_DATA',
        items: scrapeState.scrapedItems,
        totalPages: scrapeState.endPage,
        startPage: scrapeState.startPage
    });

    // Notify popup
    chrome.runtime.sendMessage({
        action: 'SCRAPE_COMPLETE',
        count: scrapeState.scrapedItems.length
    }).catch(() => { });
}

function pauseScrape() {
    scrapeState.isPaused = true;
    chrome.storage.local.set({ scrapeState });

    const totalPages = scrapeState.endPage - scrapeState.startPage + 1;
    const currentPageNum = scrapeState.currentPage - scrapeState.startPage + 1;
    const progress = Math.round((currentPageNum / totalPages) * 100);

    broadcastStatus(`Paused at page ${scrapeState.currentPage}. ${scrapeState.scrapedItems.length} items safe.`,
        progress,
        scrapeState.scrapedItems.length);
    console.log('[Background] Scraping paused at page', scrapeState.currentPage);
}

async function resumeScrape() {
    if (!scrapeState.isPaused || !scrapeState.isActive) {
        console.log('[Background] Cannot resume - not paused or not active');
        return;
    }

    scrapeState.isPaused = false;
    await chrome.storage.local.set({ scrapeState });

    const totalPages = scrapeState.endPage - scrapeState.startPage + 1;
    const currentPageNum = scrapeState.currentPage - scrapeState.startPage + 1;

    console.log('[Background] Resuming scrape at page', scrapeState.currentPage);
    broadcastStatus(`Resuming at page ${scrapeState.currentPage} (${currentPageNum}/${totalPages})...`,
        Math.round((currentPageNum / totalPages) * 100),
        scrapeState.scrapedItems.length);

    // Continue to next page if we already collected current page data
    if (scrapeState.currentPage < scrapeState.endPage) {
        scrapeState.currentPage++;

        let nextUrl = scrapeState.searchUrl;
        if (nextUrl.includes('?')) {
            nextUrl += `&page=${scrapeState.currentPage}`;
        } else {
            nextUrl += `?page=${scrapeState.currentPage}`;
        }

        chrome.tabs.update(scrapeState.tabId, { url: nextUrl });
    } else {
        finishScraping(scrapeState.tabId);
    }
}

function stopScrape() {
    scrapeState.isActive = false;
    scrapeState.isPaused = false;
    chrome.storage.local.set({ scrapeState });
    broadcastStatus(`Stopped at page ${scrapeState.currentPage}. ${scrapeState.scrapedItems.length} items collected and saved.`, 0, scrapeState.scrapedItems.length);
    console.log('[Background] Scraping stopped by user at page', scrapeState.currentPage);
}

async function downloadCurrentData() {
    if (scrapeState.scrapedItems.length === 0) {
        broadcastStatus('No items to download yet!', 0, 0);
        return;
    }

    console.log(`[Background] Downloading current ${scrapeState.scrapedItems.length} items`);

    chrome.runtime.sendMessage({
        action: 'DOWNLOAD_STARTED',
        count: scrapeState.scrapedItems.length
    }).catch(() => { });

    // Get active tab to trigger download
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab) {
        chrome.tabs.sendMessage(tab.id, {
            action: 'DOWNLOAD_SCRAPED_DATA',
            items: scrapeState.scrapedItems,
            totalPages: scrapeState.currentPage,
            startPage: scrapeState.startPage,
            isPartial: true
        });
    }
}

async function downloadRecoveryData() {
    if (scrapeState.scrapedItems.length === 0) {
        broadcastStatus('No recovery data found!', 0, 0);
        return;
    }

    console.log(`[Background] Downloading recovery data: ${scrapeState.scrapedItems.length} items from pages ${scrapeState.startPage}-${scrapeState.currentPage}`);

    chrome.runtime.sendMessage({
        action: 'DOWNLOAD_STARTED',
        count: scrapeState.scrapedItems.length
    }).catch(() => { });

    // Get active tab to trigger download
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab && tab.url && tab.url.includes('amazon')) {
        chrome.tabs.sendMessage(tab.id, {
            action: 'DOWNLOAD_SCRAPED_DATA',
            items: scrapeState.scrapedItems,
            totalPages: scrapeState.currentPage,
            startPage: scrapeState.startPage,
            isPartial: true
        });
    } else {
        // Fallback: Create download directly in background
        downloadAsBlob(scrapeState.scrapedItems, scrapeState.startPage, scrapeState.currentPage);
    }
}

function downloadAsBlob(items, startPage, endPage) {
    const formattedData = {
        timestamp: new Date().toISOString(),
        totalProducts: items.length,
        isPartialData: true,
        startPage: startPage,
        lastSuccessfulPage: endPage,
        data: groupItemsByBrand(items)
    };

    const json = JSON.stringify(formattedData, null, 2);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);

    chrome.downloads.download({
        url: url,
        filename: `amazon_scrape_recovery_p${startPage}-${endPage}_${items.length}items.json`,
        saveAs: true
    });
}

function groupItemsByBrand(items) {
    const groupedData = {};

    items.forEach(item => {
        const brand = item.brand || "Unknown Brand";

        if (!groupedData[brand]) {
            groupedData[brand] = { products: [] };
        }

        groupedData[brand].products.push({
            asin: item.url ? (item.url.match(/\/dp\/([A-Z0-9]{10})/)?.[1] || null) : null,
            title: item.title,
            brand: brand,
            image_url: item.image,
            image_url_clean: item.image,
            bullet_point_1: null,
            bullet_point_2: null,
            description: "Not available",
            product_url: item.url,
            bsr: item.bsr === 'N/A' ? null : parseInt(String(item.bsr).replace(/[^0-9]/g, '')),
            publish_date: item.dateAdded === 'N/A' ? null : item.dateAdded,
            rating_value: null,
            rating_count: null,
            price: item.price === 'N/A' ? null : parseFloat(String(item.price).replace(/[^0-9,.]/g, '').replace(',', '.')),
            sales_badge: item.salesLastMonth === 'N/A' ? "Not available" : item.salesLastMonth,
            last_seen: new Date().toISOString(),
            first_seen: new Date().toISOString()
        });
    });

    return groupedData;
}

function clearRecoveryData() {
    scrapeState = {
        isActive: false,
        isPaused: false,
        startPage: 1,
        endPage: 1,
        currentPage: 1,
        searchUrl: '',
        scrapedItems: [],
        tabId: null,
        lastError: null
    };
    chrome.storage.local.set({ scrapeState });
    console.log('[Background] Recovery data cleared');
}

function broadcastStatus(status, progress, itemsCollected) {
    chrome.runtime.sendMessage({
        action: 'SCRAPE_STATUS',
        status: status,
        progress: progress,
        itemsCollected: itemsCollected || scrapeState.scrapedItems.length
    }).catch(() => { }); // Ignore if popup is closed
}

function broadcastError(error) {
    chrome.runtime.sendMessage({
        action: 'SCRAPE_ERROR',
        error: error
    }).catch(() => { });
}

// Listen for tab updates to detect when search results page finishes loading
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
    // Restore state first!
    await restoreState();

    if (!scrapeState.isActive || tabId !== scrapeState.tabId) return;
    if (scrapeState.isPaused) return;
    if (changeInfo.status !== 'complete') return;

    const url = tab.url || '';

    // Check if we're on a search results page
    if (url.includes('/s?') || url.includes('/s/')) {
        const totalPages = scrapeState.endPage - scrapeState.startPage + 1;
        const currentPageNum = scrapeState.currentPage - scrapeState.startPage + 1;

        console.log(`[Background] Search page ${scrapeState.currentPage} loaded, waiting for BSR data...`);
        broadcastStatus(`Page ${scrapeState.currentPage} (${currentPageNum}/${totalPages}): Waiting for BSR data...`,
            Math.round(((currentPageNum - 1) / totalPages) * 100),
            scrapeState.scrapedItems.length);

        // Wait a bit for page to render, then tell content script to prepare batch
        setTimeout(() => {
            if (scrapeState.isActive && !scrapeState.isPaused) {
                chrome.tabs.sendMessage(tabId, {
                    action: 'PREPARE_BATCH',
                    batchSize: scrapeState.batchSize
                });
            }
        }, 2000);
    }
});

// Handle tab close - save state
chrome.tabs.onRemoved.addListener(async (tabId) => {
    if (tabId === scrapeState.tabId && scrapeState.isActive) {
        scrapeState.isActive = false;
        scrapeState.lastError = 'Tab was closed';
        await chrome.storage.local.set({ scrapeState });
        console.log('[Background] Tab closed, state saved with', scrapeState.scrapedItems.length, 'items at page', scrapeState.currentPage);
    }
});
