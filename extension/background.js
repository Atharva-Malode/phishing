// Cross-Browser Background Script - Zero-Backend Phishing URL & Gmail Threat Engine
// Runs phishing_model.pkl & vectorizer.pkl directly in JavaScript!

const extAPI = (typeof chrome !== 'undefined' && chrome.runtime) ? chrome : (typeof browser !== 'undefined' ? browser : self);
const actionAPI = extAPI.action || extAPI.browserAction;
const OFFSCREEN_DOCUMENT_PATH = 'offscreen.html';

// In-memory tab results cache
const tabAnalysisCache = new Map();

// In-memory Gmail threat analysis cache
const gmailAnalysisCache = new Map();

// Track opened warning windows
const openedPhishingWindows = new Set();

// Default extension settings
const DEFAULT_SETTINGS = {
  threshold: 0.50,
  enableBanner: true,
  whitelist: ["google.com", "github.com", "microsoft.com", "wikipedia.org", "apple.com", "amazon.com", "mail.google.com"]
};

// ================= IN-MEMORY ML MODEL & VECTORIZER =================
let mlModelData = null;
let modelLoadPromise = null;

async function loadMLModel() {
  if (mlModelData) return mlModelData;
  if (modelLoadPromise) return await modelLoadPromise;

  modelLoadPromise = (async () => {
    try {
      const modelUrl = extAPI.runtime.getURL('models/phishing_model_data.json');
      const resp = await fetch(modelUrl);
      if (resp.ok) {
        mlModelData = await resp.json();
        console.log("[Background] Successfully loaded phishing_model & vectorizer into JavaScript!");
        return mlModelData;
      }
    } catch (err) {
      console.warn("[Background] Failed to load local JSON model, fallback available:", err);
    }
    return null;
  })();

  return await modelLoadPromise;
}

// Pre-load ML Model on startup
loadMLModel();

// Perform pure JavaScript TF-IDF + LogisticRegression inference (exact match to Python pkl!)
function predictWithPKLModel(domain) {
  if (!mlModelData || !mlModelData.vocabulary || !mlModelData.coefficients) {
    return null;
  }

  const text = (domain || '').toLowerCase();
  const words = text.match(/\b\w\w+\b/g) || [];
  const termCounts = new Map();

  // 1-grams
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    termCounts.set(w, (termCounts.get(w) || 0) + 1);
  }
  // 2-grams (as configured in ngram_range=(1,2))
  for (let i = 0; i < words.length - 1; i++) {
    const bi = words[i] + ' ' + words[i + 1];
    termCounts.set(bi, (termCounts.get(bi) || 0) + 1);
  }

  let l2Sum = 0;
  const activeFeatures = [];

  for (const [term, count] of termCounts.entries()) {
    if (term in mlModelData.vocabulary) {
      const idx = mlModelData.vocabulary[term];
      const idf = mlModelData.idf[idx];
      const tfidf = count * idf;
      l2Sum += tfidf * tfidf;
      activeFeatures.push({ idx, tfidf });
    }
  }

  const l2Norm = Math.sqrt(l2Sum);
  let logit = mlModelData.intercept || 0;

  for (const feat of activeFeatures) {
    const normalizedTfidf = l2Norm > 0 ? feat.tfidf / l2Norm : 0;
    logit += normalizedTfidf * mlModelData.coefficients[feat.idx];
  }

  // Sigmoid activation
  const prob = 1.0 / (1.0 + Math.exp(-logit));
  const isPhishing = prob >= 0.50;

  return {
    isPhishing: isPhishing,
    prob: prob,
    score: Math.round(prob * 100),
    activeTermsCount: activeFeatures.length
  };
}

// Ensure settings & offscreen document are pre-warmed on background startup
extAPI.runtime.onInstalled?.addListener(async () => {
  try {
    const existing = await extAPI.storage.local.get(['settings', 'blockedDomains']);
    if (!existing.settings) {
      await extAPI.storage.local.set({ settings: DEFAULT_SETTINGS });
    }
    if (!existing.blockedDomains) {
      await extAPI.storage.local.set({ blockedDomains: [] });
    }
  } catch (e) {
    console.error("Storage init error:", e);
  }
  ensureOffscreenDocument();
  loadMLModel();
});

// Pre-warm offscreen document on service worker start if supported
ensureOffscreenDocument();

async function ensureOffscreenDocument() {
  try {
    if (!extAPI.offscreen || typeof extAPI.offscreen.hasDocument !== 'function') {
      return;
    }
    if (await extAPI.offscreen.hasDocument()) return;
    await extAPI.offscreen.createDocument({
      url: OFFSCREEN_DOCUMENT_PATH,
      reasons: ['WORKERS', 'DOM_PARSER'],
      justification: 'Run AI Security Model ONNX inference'
    });
  } catch (err) {}
}

function shouldSkipUrl(url) {
  if (!url) return true;
  const skipProtocols = ['chrome:', 'chrome-extension:', 'moz-extension:', 'edge:', 'about:', 'devtools:', 'view-source:'];
  return skipProtocols.some(proto => url.startsWith(proto));
}

function isDomainWhitelisted(url, whitelist) {
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return whitelist.some(domain => {
      const d = domain.trim().toLowerCase();
      return d && (hostname === d || hostname.endsWith('.' + d));
    });
  } catch (e) {
    return false;
  }
}

function isDomainBlocked(url, blockedList) {
  if (!url || !blockedList || blockedList.length === 0) return false;
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return blockedList.some(domain => {
      const d = domain.trim().toLowerCase();
      return d && (hostname === d || hostname.endsWith('.' + d));
    });
  } catch (e) {
    return false;
  }
}

// Synchronous fast heuristic score (< 0.01ms)
function fastHeuristicCheck(url) {
  let riskScore = 0.05;
  const reasons = [];

  try {
    const urlObj = new URL(url);
    const hostname = urlObj.hostname.toLowerCase();
    const pathAndQuery = (urlObj.pathname + urlObj.search).toLowerCase();

    // Check IP host
    if (/^(\d{1,3}\.){3}\d{1,3}$/.test(hostname)) {
      riskScore += 0.45;
      reasons.push("Uses raw IP address host");
    }

    // Check suspicious TLDs
    const suspiciousTlds = ['.xyz', '.top', '.work', '.click', '.buzz', '.loan', '.gq', '.cf', '.tk', '.ga', '.ml', '.rest', '.fit', '.icu', '.cam'];
    for (const tld of suspiciousTlds) {
      if (hostname.endsWith(tld)) {
        riskScore += 0.30;
        reasons.push(`Suspicious top-level domain (${tld})`);
        break;
      }
    }

    // Check subdomains count
    const parts = hostname.split('.').filter(p => p.length > 0);
    if (parts.length >= 4) {
      riskScore += 0.20;
      reasons.push(`Unusual subdomains count (${parts.length})`);
    }

    // Keywords check
    const keywords = ['login', 'signin', 'verify', 'account', 'banking', 'secure', 'update', 'credential', 'paypal', 'appleid', 'microsoft', 'netflix', 'wallet', 'security', 'checkpoint'];
    let kwCount = 0;
    for (const kw of keywords) {
      if (pathAndQuery.includes(kw) || hostname.includes(kw)) kwCount++;
    }
    if (kwCount >= 2) {
      riskScore += 0.30;
      reasons.push(`Multiple sensitive security keywords (${kwCount})`);
    } else if (kwCount === 1) {
      riskScore += 0.12;
      reasons.push("Contains sensitive authentication keywords");
    }

    if (url.length > 75) {
      riskScore += 0.15;
      reasons.push(`Abnormally long URL length (${url.length} chars)`);
    }

    if (urlObj.protocol === 'http:') {
      riskScore += 0.15;
      reasons.push("Insecure connection (HTTP)");
    }
  } catch (e) {}

  const finalScore = Math.min(0.99, Math.max(0.01, riskScore));
  return {
    url,
    phishingScore: finalScore,
    safeScore: 1 - finalScore,
    isPhishing: finalScore >= 0.50,
    reasons,
    source: 'FAST_HEURISTIC'
  };
}

// Automatically open alert window on phishing site detection
function autoOpenPhishingWindow(tabId, data) {
  if (!data || !data.isPhishing) return;
  const key = `${tabId}_${data.url}`;
  if (openedPhishingWindows.has(key)) return;
  openedPhishingWindows.add(key);

  if (actionAPI && typeof actionAPI.openPopup === 'function') {
    actionAPI.openPopup().catch(() => {
      openStandaloneWindow();
    });
  } else {
    openStandaloneWindow();
  }

  function openStandaloneWindow() {
    try {
      if (extAPI.windows && typeof extAPI.windows.create === 'function') {
        extAPI.windows.create({
          url: extAPI.runtime.getURL(`popup/popup.html?tabId=${tabId}&auto=true`),
          type: 'popup',
          width: 500,
          height: 620,
          focused: true
        });
      }
    } catch (e) {
      console.error("[Background] Error opening popup window:", e);
    }
  }
}

// Analyze tab URL (hybrid: PKL ML model + heuristics + ONNX)
async function analyzeTabUrl(tabId, url) {
  if (shouldSkipUrl(url)) {
    updateBadge(tabId, 'SKIP', '#6B7280', 'icons/icon48.png');
    const result = { url, isSkipped: true, isPhishing: false, phishingScore: 0, status: 'SYSTEM' };
    tabAnalysisCache.set(tabId, result);
    return result;
  }

  const { settings, blockedDomains = [] } = await extAPI.storage.local.get(['settings', 'blockedDomains']);
  const currentSettings = settings || DEFAULT_SETTINGS;

  // Check if domain is blocked by user
  if (isDomainBlocked(url, blockedDomains)) {
    updateBadge(tabId, 'BLOCK', '#EF4444', 'icons/icon_danger48.png');
    const result = {
      url,
      isBlocked: true,
      isPhishing: true,
      phishingScore: 0.99,
      status: 'BLOCKED',
      reasons: ['Website blocked by user after phishing warning']
    };
    tabAnalysisCache.set(tabId, result);

    const blockedPageUrl = extAPI.runtime.getURL(
      `blocked.html?url=${encodeURIComponent(url)}&domain=${encodeURIComponent(new URL(url).hostname)}&score=0.99`
    );
    extAPI.tabs.update(tabId, { url: blockedPageUrl }).catch(() => {});
    return result;
  }

  if (isDomainWhitelisted(url, currentSettings.whitelist || [])) {
    updateBadge(tabId, 'TRUST', '#3B82F6', 'icons/icon_safe48.png');
    const result = { url, isWhitelisted: true, isPhishing: false, phishingScore: 0, status: 'WHITELISTED' };
    tabAnalysisCache.set(tabId, result);
    return result;
  }

  // 1. FAST JAVASCRIPT PKL MODEL + HEURISTIC INFERENCE (< 0.01ms)
  await loadMLModel();
  let hostname = '';
  try { hostname = new URL(url).hostname; } catch (e) { hostname = url; }
  
  const pklResult = predictWithPKLModel(hostname);
  const heuristic = fastHeuristicCheck(url);

  let combinedScore = heuristic.phishingScore;
  let source = 'FAST_HEURISTIC';

  if (pklResult) {
    combinedScore = (pklResult.prob * 0.7) + (heuristic.phishingScore * 0.3);
    source = 'JS_PKL_MODEL';
  }

  const instantResult = {
    url,
    phishingScore: combinedScore,
    safeScore: 1 - combinedScore,
    isPhishing: combinedScore >= currentSettings.threshold,
    reasons: heuristic.reasons,
    source: source
  };

  tabAnalysisCache.set(tabId, instantResult);

  if (instantResult.isPhishing) {
    updateBadge(tabId, 'ALERT', '#EF4444', 'icons/icon_danger48.png');
    autoOpenPhishingWindow(tabId, instantResult);
  } else {
    updateBadge(tabId, 'SAFE', '#10B981', 'icons/icon_safe48.png');
  }

  if (currentSettings.enableBanner) {
    notifyContentScript(tabId, instantResult);
  }

  return instantResult;
}

function updateBadge(tabId, text, color, iconPath) {
  try {
    if (actionAPI && typeof actionAPI.setBadgeText === 'function') {
      actionAPI.setBadgeText({ tabId, text });
      actionAPI.setBadgeBackgroundColor({ tabId, color });
      if (iconPath && typeof actionAPI.setIcon === 'function') {
        actionAPI.setIcon({ tabId, path: iconPath });
      }
    }
  } catch (e) {}
}

function notifyContentScript(tabId, data) {
  const sendWithRetry = (retriesLeft) => {
    extAPI.tabs.sendMessage(tabId, { action: 'SHOW_PHISHING_WARNING', data })
      .then(() => {})
      .catch(() => {
        if (retriesLeft > 0) {
          setTimeout(() => sendWithRetry(retriesLeft - 1), 300);
        } else if (extAPI.scripting && typeof extAPI.scripting.executeScript === 'function') {
          extAPI.scripting.executeScript({
            target: { tabId },
            files: ['content.js']
          }).catch(() => {});
        }
      });
  };

  sendWithRetry(5);
}

// ================= GMAIL EMAIL & LINK EVALUATION (100% IN JAVASCRIPT) =================

function analyzeEmailText(text) {
  const lower = (text || '').toLowerCase();
  const keywords = [
    'urgent', 'verify your account', 'account suspended', 'password expired',
    'click here to verify', 'wire transfer', 'cryptocurrency', 'lottery winner',
    'login immediately', 'unauthorized access', 'update payment', 'bank account',
    'security alert', 'deactivation notice', 'claim prize', 'gift card',
    'irs refund', 'billing issue', 'reset your password', 'confirm identity'
  ];

  let kwCount = 0;
  const matched = [];
  keywords.forEach(kw => {
    if (lower.includes(kw)) {
      kwCount++;
      matched.push(kw);
    }
  });

  const isPhishing = kwCount >= 2;
  const score = isPhishing ? Math.min(95, 50 + kwCount * 12) : (kwCount === 1 ? 35 : 8);

  return {
    is_phishing: isPhishing,
    score: score,
    explanation: isPhishing
      ? `Detected ${kwCount} sensitive phishing triggers: "${matched.slice(0, 3).join('", "')}"`
      : 'Clean email subject & text structure',
    source: 'JS_NLP_CLASSIFIER'
  };
}

// Link analysis using pure JavaScript ML Model (phishing_model.pkl & vectorizer.pkl)
async function analyzeLinkUrl(linkUrl) {
  if (!linkUrl) {
    return { url: '', domain: '', is_phishing: false, score: 0, explanation: 'Empty link' };
  }

  await loadMLModel();

  const { settings, blockedDomains = [] } = await extAPI.storage.local.get(['settings', 'blockedDomains']);
  const currentSettings = settings || DEFAULT_SETTINGS;
  const whitelist = currentSettings.whitelist || DEFAULT_SETTINGS.whitelist;

  let domain = linkUrl;
  try {
    const parsed = new URL(linkUrl.includes('://') ? linkUrl : 'http://' + linkUrl);
    domain = parsed.hostname || parsed.pathname.split('/')[0];
    if (domain.startsWith('www.')) domain = domain.slice(4);
  } catch (e) {}

  // 1. Check if domain is in whitelist or is an official major platform
  const trustedPlatforms = ['google.com', 'google.co', 'google.de', 'google.co.in', 'google.co.uk', 'maps.google.com', 'xing.com', 'linkedin.com', 'github.com', 'microsoft.com', 'apple.com', 'amazon.com', 'wikipedia.org'];
  const isTrusted = isDomainWhitelisted(linkUrl, whitelist) || trustedPlatforms.some(t => domain === t || domain.endsWith('.' + t));

  if (isTrusted) {
    return {
      url: linkUrl,
      domain: domain,
      is_phishing: false,
      score: 2,
      explanation: 'Verified trusted domain',
      source: 'WHITELIST'
    };
  }

  // 2. Check if blocked by user
  if (isDomainBlocked(linkUrl, blockedDomains)) {
    return {
      url: linkUrl,
      domain: domain,
      is_phishing: true,
      score: 99,
      explanation: 'Blocked domain in user settings',
      source: 'BLOCKED_LIST'
    };
  }

  const pklRes = predictWithPKLModel(domain);
  const fastHeuristic = fastHeuristicCheck(linkUrl);

  let finalProb = fastHeuristic.phishingScore;
  if (pklRes) {
    finalProb = (pklRes.prob * 0.75) + (fastHeuristic.phishingScore * 0.25);
  }

  const isPhishing = finalProb >= (currentSettings.threshold || 0.50);
  const score = Math.round(finalProb * 100);

  return {
    url: linkUrl,
    domain: domain,
    is_phishing: isPhishing,
    score: score,
    explanation: isPhishing
      ? `Flagged as phishing domain by ML Model (${score}% risk)`
      : `Verified legitimate link (${100 - score}% safe)`,
    source: 'JS_PKL_MODEL'
  };
}

// Process a single email immediately
async function processSingleGmailEmail(email) {
  await loadMLModel();
  const textToScan = `${email.subject || ''} ${email.snippet || ''} ${email.body || ''}`;
  const emailResult = analyzeEmailText(textToScan);
  const linkResults = [];

  if (Array.isArray(email.links) && email.links.length > 0) {
    const uniqueUrls = [...new Set(email.links)].filter(l => typeof l === 'string' && (l.startsWith('http://') || l.startsWith('https://')));
    for (const l of uniqueUrls) {
      const lRes = await analyzeLinkUrl(l);
      linkResults.push(lRes);
    }
  }

  const hasPhishingLink = linkResults.some(l => l.is_phishing);
  const isOverallPhishing = emailResult.is_phishing || hasPhishingLink;
  const maxScore = Math.max(emailResult.score, ...linkResults.map(l => l.score), isOverallPhishing ? 75 : 10);

  return {
    id: email.id || Math.random().toString(36).substring(2, 9),
    subject: email.subject || '(No Subject)',
    sender: email.sender || 'Unknown Sender',
    snippet: email.snippet || '',
    is_phishing: isOverallPhishing,
    score: maxScore,
    emailScore: emailResult.score,
    emailExplanation: emailResult.explanation,
    emailSource: emailResult.source,
    links: linkResults,
    hasLinks: linkResults.length > 0,
    phishingLinksCount: linkResults.filter(l => l.is_phishing).length
  };
}

// Batch process Gmail visible emails and all contained links
async function processGmailEmails(emails) {
  await loadMLModel();
  const results = [];
  for (const email of emails) {
    const res = await processSingleGmailEmail(email);
    results.push(res);
  }
  return results;
}

// Navigation event listeners
extAPI.webNavigation?.onCommitted.addListener((details) => {
  if (details.frameId === 0 && details.url) {
    analyzeTabUrl(details.tabId, details.url);
  }
});

extAPI.tabs?.onUpdated.addListener((tabId, changeInfo, tab) => {
  if ((changeInfo.status === 'loading' || changeInfo.status === 'complete') && tab.url) {
    analyzeTabUrl(tabId, tab.url);
  }
});

extAPI.tabs?.onActivated.addListener(async (activeInfo) => {
  try {
    const tab = await extAPI.tabs.get(activeInfo.tabId);
    if (tab && tab.url) {
      if (!tabAnalysisCache.has(activeInfo.tabId)) {
        analyzeTabUrl(activeInfo.tabId, tab.url);
      }
    }
  } catch (e) {}
});

extAPI.tabs?.onRemoved.addListener((tabId) => {
  tabAnalysisCache.delete(tabId);
  gmailAnalysisCache.delete(tabId);
});

// Runtime message listeners
extAPI.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === 'GET_TAB_ANALYSIS') {
    if (message.tabId) {
      const cachedByTab = tabAnalysisCache.get(parseInt(message.tabId));
      if (cachedByTab) {
        sendResponse(cachedByTab);
        return true;
      }
    }

    extAPI.tabs.query({ active: true, currentWindow: true }).then(async (tabs) => {
      if (!tabs || tabs.length === 0) {
        sendResponse({ error: 'No active tab found' });
        return;
      }
      const activeTab = tabs[0];
      let cached = tabAnalysisCache.get(activeTab.id);

      if (!cached || cached.url !== activeTab.url) {
        cached = await analyzeTabUrl(activeTab.id, activeTab.url);
      }

      sendResponse(cached);
    });
    return true;
  }

  // Single email processing endpoint (streams results one by one)
  if (message.action === 'SCAN_SINGLE_GMAIL_EMAIL') {
    (async () => {
      try {
        const analyzed = await processSingleGmailEmail(message.email || {});
        const tabId = sender && sender.tab ? sender.tab.id : null;
        if (tabId) {
          let currentCache = (message.reset || !gmailAnalysisCache.has(tabId))
            ? { totalScanned: 0, phishingCount: 0, safeCount: 0, emails: [] }
            : gmailAnalysisCache.get(tabId);
          currentCache.emails.push(analyzed);
          currentCache.totalScanned = currentCache.emails.length;
          currentCache.phishingCount = currentCache.emails.filter(e => e.is_phishing).length;
          currentCache.safeCount = currentCache.emails.filter(e => !e.is_phishing).length;
          currentCache.timestamp = Date.now();
          gmailAnalysisCache.set(tabId, currentCache);
        }
        sendResponse({ success: true, email: analyzed });
      } catch (err) {
        console.error("Error scanning single email:", err);
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  // Batch Gmail scanner endpoint
  if (message.action === 'SCAN_GMAIL_EMAILS') {
    (async () => {
      try {
        const emails = message.emails || [];
        const analyzed = await processGmailEmails(emails);
        const tabId = sender && sender.tab ? sender.tab.id : null;

        if (tabId) {
          gmailAnalysisCache.set(tabId, {
            timestamp: Date.now(),
            totalScanned: analyzed.length,
            phishingCount: analyzed.filter(e => e.is_phishing).length,
            safeCount: analyzed.filter(e => !e.is_phishing).length,
            emails: analyzed
          });
        }

        sendResponse({ success: true, emails: analyzed });
      } catch (err) {
        console.error("Error scanning Gmail emails:", err);
        sendResponse({ success: false, error: err.message, emails: [] });
      }
    })();
    return true;
  }

  // Get cached Gmail analysis for popup
  if (message.action === 'GET_GMAIL_ANALYSIS') {
    (async () => {
      let targetTabId = message.tabId;
      if (!targetTabId) {
        const tabs = await extAPI.tabs.query({ active: true, currentWindow: true });
        if (tabs && tabs[0]) targetTabId = tabs[0].id;
      }

      const cached = targetTabId ? gmailAnalysisCache.get(parseInt(targetTabId)) : null;
      sendResponse(cached || { totalScanned: 0, phishingCount: 0, safeCount: 0, emails: [] });
    })();
    return true;
  }

  if (message.action === 'SCAN_SINGLE_LINK') {
    (async () => {
      const res = await analyzeLinkUrl(message.url);
      sendResponse(res);
    })();
    return true;
  }

  if (message.action === 'BLOCK_DOMAIN') {
    (async () => {
      try {
        let domainToBlock = message.domain;
        if (!domainToBlock && message.url) {
          domainToBlock = new URL(message.url).hostname;
        }
        if (domainToBlock) domainToBlock = domainToBlock.toLowerCase();

        if (!domainToBlock) {
          sendResponse({ success: false, error: 'No domain provided' });
          return;
        }

        const { blockedDomains = [] } = await extAPI.storage.local.get(['blockedDomains']);
        if (!blockedDomains.includes(domainToBlock)) {
          blockedDomains.push(domainToBlock);
          await extAPI.storage.local.set({ blockedDomains });
        }

        const redirectUrl = extAPI.runtime.getURL(
          `blocked.html?url=${encodeURIComponent(message.url || '')}&domain=${encodeURIComponent(domainToBlock)}&score=${encodeURIComponent(message.score || '0.90')}&reasons=${encodeURIComponent(JSON.stringify(message.reasons || []))}`
        );

        const targetTabId = message.tabId || (sender && sender.tab ? sender.tab.id : null);
        if (targetTabId) {
          updateBadge(targetTabId, 'BLOCK', '#EF4444', 'icons/icon_danger48.png');
          extAPI.tabs.update(targetTabId, { url: redirectUrl }).catch(() => {});
        } else {
          extAPI.tabs.query({ active: true, currentWindow: true }).then(tabs => {
            if (tabs && tabs[0]) {
              updateBadge(tabs[0].id, 'BLOCK', '#EF4444', 'icons/icon_danger48.png');
              extAPI.tabs.update(tabs[0].id, { url: redirectUrl }).catch(() => {});
            }
          });
        }

        sendResponse({ success: true, blockedDomains });
      } catch (err) {
        console.error("Error blocking domain:", err);
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  if (message.action === 'UNBLOCK_DOMAIN') {
    (async () => {
      try {
        let domainToUnblock = message.domain;
        if (!domainToUnblock && message.url) {
          domainToUnblock = new URL(message.url).hostname;
        }
        if (domainToUnblock) domainToUnblock = domainToUnblock.toLowerCase();

        const { blockedDomains = [] } = await extAPI.storage.local.get(['blockedDomains']);
        const updated = blockedDomains.filter(d => d.toLowerCase() !== domainToUnblock);
        await extAPI.storage.local.set({ blockedDomains: updated });

        sendResponse({ success: true, blockedDomains: updated });
      } catch (err) {
        console.error("Error unblocking domain:", err);
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  if (message.action === 'GET_BLOCKED_DOMAINS') {
    extAPI.storage.local.get(['blockedDomains']).then(({ blockedDomains = [] }) => {
      sendResponse({ blockedDomains });
    });
    return true;
  }

  if (message.action === 'SCAN_CUSTOM_URL') {
    (async () => {
      const res = await analyzeLinkUrl(message.url);
      sendResponse({
        url: message.url,
        phishingScore: res.score / 100.0,
        safeScore: (100 - res.score) / 100.0,
        isPhishing: res.is_phishing,
        reasons: [res.explanation],
        source: 'JS_PKL_MODEL'
      });
    })();
    return true;
  }

  if (message.action === 'RE_ANALYZE_TAB') {
    extAPI.tabs.query({ active: true, currentWindow: true }).then(async (tabs) => {
      if (tabs && tabs.length > 0) {
        const activeTab = tabs[0];
        const fresh = await analyzeTabUrl(activeTab.id, activeTab.url);
        sendResponse(fresh);
      }
    });
    return true;
  }
});
