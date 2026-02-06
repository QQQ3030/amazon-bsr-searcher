document.addEventListener('DOMContentLoaded', async () => {
    const scrapeBtn = document.getElementById('scrapeBtn');
    const activeControls = document.getElementById('activeControls');
    const pauseBtn = document.getElementById('pauseBtn');
    const stopBtn = document.getElementById('stopBtn');
    const downloadBtn = document.getElementById('downloadBtn');
    const startPageInput = document.getElementById('startPage');
    const endPageInput = document.getElementById('endPage');
    const statusDiv = document.getElementById('status');
    const progressFill = document.getElementById('progress');
    const itemCount = document.getElementById('itemCount');
    const recoverySection = document.getElementById('recoverySection');
    const recoveryCount = document.getElementById('recoveryCount');
    const recoveryPage = document.getElementById('recoveryPage');
    const resumePageNum = document.getElementById('resumePageNum');
    const resumeFromLastBtn = document.getElementById('resumeFromLastBtn');
    const downloadRecoveryBtn = document.getElementById('downloadRecoveryBtn');
    const clearRecoveryBtn = document.getElementById('clearRecoveryBtn');

    let isPaused = false;
    let lastScrapeState = null;

    // Check for existing scrape state on popup open
    await checkForRecovery();

    // Start scraping
    scrapeBtn.addEventListener('click', async () => {
        const startPage = parseInt(startPageInput.value, 10);
        const endPage = parseInt(endPageInput.value, 10);

        if (!startPage || startPage < 1) {
            statusDiv.textContent = 'Please enter a valid start page.';
            return;
        }

        if (!endPage || endPage < 1) {
            statusDiv.textContent = 'Please enter a valid end page.';
            return;
        }

        if (endPage < startPage) {
            statusDiv.textContent = 'End page must be >= start page.';
            return;
        }

        // Get active tab
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

        if (!tab.url.includes('amazon')) {
            statusDiv.textContent = 'Please use this on an Amazon search page.';
            return;
        }

        // Check if on a search results page
        if (!tab.url.includes('/s?') && !tab.url.includes('/s/')) {
            statusDiv.textContent = 'Please navigate to an Amazon search results page first.';
            return;
        }

        const batchSize = parseInt(document.getElementById('batchSize').value, 10) || 1;

        showActiveControls();
        statusDiv.textContent = `Starting scrape from page ${startPage} to ${endPage} (Batch: ${batchSize})...`;
        progressFill.style.width = '5%';
        progressFill.style.backgroundColor = '#ff9900';
        isPaused = false;
        updatePauseButton();

        // Send message to background script to start active scraping
        chrome.runtime.sendMessage({
            action: 'START_ACTIVE_SCRAPE',
            startPage: startPage,
            endPage: endPage,
            batchSize: batchSize,
            tabId: tab.id,
            url: tab.url
        });
    });

    // Resume from last page button
    resumeFromLastBtn.addEventListener('click', async () => {
        if (!lastScrapeState) return;

        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

        if (!tab.url.includes('amazon')) {
            statusDiv.textContent = 'Please navigate to an Amazon search page first.';
            return;
        }

        showActiveControls();
        recoverySection.classList.remove('active');
        statusDiv.textContent = `Resuming from page ${lastScrapeState.currentPage}...`;
        progressFill.style.width = '5%';
        progressFill.style.backgroundColor = '#ff9900';
        isPaused = false;
        updatePauseButton();

        // Resume scraping from where we left off
        chrome.runtime.sendMessage({
            action: 'RESUME_FROM_PAGE',
            tabId: tab.id,
            url: tab.url
        });
    });

    // Pause/Resume button
    pauseBtn.addEventListener('click', () => {
        isPaused = !isPaused;
        updatePauseButton();

        if (isPaused) {
            chrome.runtime.sendMessage({ action: 'PAUSE_SCRAPE' });
            statusDiv.textContent = 'Paused. Click Resume to continue or Download to save progress.';
        } else {
            chrome.runtime.sendMessage({ action: 'RESUME_SCRAPE' });
            statusDiv.textContent = 'Resuming...';
        }
    });

    // Stop button
    stopBtn.addEventListener('click', async () => {
        chrome.runtime.sendMessage({ action: 'STOP_SCRAPE' });
        statusDiv.textContent = 'Stopped. You can download the collected items or resume later.';

        // Keep download button visible for a moment
        setTimeout(() => {
            checkForRecovery();
        }, 500);
    });

    // Download Now button (during scraping)
    downloadBtn.addEventListener('click', () => {
        chrome.runtime.sendMessage({ action: 'DOWNLOAD_CURRENT' });
        statusDiv.textContent = 'Downloading current progress...';
    });

    // Recovery download button
    downloadRecoveryBtn.addEventListener('click', () => {
        chrome.runtime.sendMessage({ action: 'DOWNLOAD_RECOVERY' });
        statusDiv.textContent = 'Downloading recovered data...';
    });

    // Clear recovery data
    clearRecoveryBtn.addEventListener('click', async () => {
        chrome.runtime.sendMessage({ action: 'CLEAR_RECOVERY' });
        recoverySection.classList.remove('active');
        lastScrapeState = null;
        statusDiv.textContent = 'Previous data cleared. Ready to start fresh!';
    });

    // Listen for status updates from background script
    chrome.runtime.onMessage.addListener((message) => {
        if (message.action === 'SCRAPE_STATUS') {
            statusDiv.textContent = message.status;
            if (typeof message.progress === 'number') {
                progressFill.style.width = `${message.progress}%`;
            }
            if (typeof message.itemsCollected === 'number') {
                itemCount.textContent = `${message.itemsCollected} items collected`;
            }
        } else if (message.action === 'SCRAPE_COMPLETE') {
            statusDiv.textContent = `Done! Scraped ${message.count} items. JSON file downloading...`;
            progressFill.style.width = '100%';
            progressFill.style.backgroundColor = '#00c853';
            resetUI();
        } else if (message.action === 'SCRAPE_ERROR') {
            statusDiv.textContent = `Error: ${message.error}. Your data is safe - use Download Now!`;
            progressFill.style.backgroundColor = '#c40000';
            // Show recovery section if there's data
            checkForRecovery();
        } else if (message.action === 'DOWNLOAD_STARTED') {
            statusDiv.textContent = `Downloading ${message.count} items...`;
        } else if (message.action === 'SCRAPE_PAUSED') {
            isPaused = true;
            updatePauseButton();
            statusDiv.textContent = message.status || 'Paused.';
        }
    });

    async function checkForRecovery() {
        try {
            const response = await chrome.runtime.sendMessage({ action: 'GET_SCRAPE_STATE' });
            lastScrapeState = response;

            if (response && response.scrapedItems && response.scrapedItems.length > 0) {
                recoveryCount.textContent = response.scrapedItems.length;
                recoveryPage.textContent = response.currentPage || 1;

                // Calculate next page to resume from
                const nextPage = (response.currentPage || 1) + 1;
                resumePageNum.textContent = nextPage;

                recoverySection.classList.add('active');

                if (response.isActive && !response.isPaused) {
                    // Scraping is still in progress
                    showActiveControls();
                    itemCount.textContent = `${response.scrapedItems.length} items collected`;
                    isPaused = response.isPaused || false;
                    updatePauseButton();

                    const totalPages = response.endPage - response.startPage + 1;
                    const currentPageNum = response.currentPage - response.startPage + 1;
                    const progress = totalPages > 0
                        ? Math.round((currentPageNum / totalPages) * 100)
                        : 0;
                    progressFill.style.width = `${progress}%`;
                    statusDiv.textContent = `Scraping page ${response.currentPage} (${currentPageNum}/${totalPages})...`;

                    // Hide recovery section if actively scraping
                    recoverySection.classList.remove('active');
                } else if (response.isActive && response.isPaused) {
                    // Paused state
                    showActiveControls();
                    itemCount.textContent = `${response.scrapedItems.length} items collected`;
                    isPaused = true;
                    updatePauseButton();
                    statusDiv.textContent = `Paused at page ${response.currentPage}. Click Resume to continue.`;
                    recoverySection.classList.remove('active');
                } else {
                    // Not active but has data - show recovery
                    resetUI();

                    // Pre-fill the start page with next page to scrape
                    if (response.endPage) {
                        startPageInput.value = nextPage;
                        endPageInput.value = response.endPage;
                    }
                }
            } else {
                recoverySection.classList.remove('active');
            }
        } catch (e) {
            console.log('Could not check for recovery:', e);
        }
    }

    function showActiveControls() {
        scrapeBtn.style.display = 'none';
        activeControls.classList.add('active');
    }

    function resetUI() {
        scrapeBtn.style.display = 'block';
        scrapeBtn.disabled = false;
        activeControls.classList.remove('active');
        isPaused = false;
        updatePauseButton();
    }

    function updatePauseButton() {
        if (isPaused) {
            pauseBtn.textContent = '▶️ Resume';
            pauseBtn.classList.add('paused');
        } else {
            pauseBtn.textContent = '⏸️ Pause';
            pauseBtn.classList.remove('paused');
        }
    }
});
