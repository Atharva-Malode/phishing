// Injected Gmail Phishing Detector & Link Scanner Content Script
// Evaluates visible inbox emails one-by-one on startup and updates display in real-time.
// Zero Python backend required - runs 100% in JavaScript.

(function () {
  const extAPI = (typeof chrome !== 'undefined' && chrome.runtime) ? chrome : (typeof browser !== 'undefined' ? browser : window);

  let isScanning = false;
  let evaluatedEmails = [];
  let inboxEvaluatedCache = [];
  let threadEvaluatedCache = new Map();
  let hasScannedInbox = false;
  let isPanelExpanded = false;
  let panelContainer = null;

  console.log("%c[GmailShield] 🛡️ AI Phishing Shield Gmail Content Script Active", "color: #3B82F6; font-weight: bold; font-size: 13px;");

  function init() {
    createFloatingPanel();
    setupNavigationListeners();
    checkAndScanCurrentView();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  // Listen for view changes (opening an email, returning to inbox)
  function setupNavigationListeners() {
    window.addEventListener('hashchange', () => {
      setTimeout(checkAndScanCurrentView, 350);
    });
    window.addEventListener('popstate', () => {
      setTimeout(checkAndScanCurrentView, 350);
    });
    document.addEventListener('click', (e) => {
      const row = e.target.closest('tr.zA');
      if (row) {
        setTimeout(checkAndScanCurrentView, 500);
      }
    }, true);
  }

  // Poll for Gmail items in current view and use cache if already scanned
  function checkAndScanCurrentView() {
    let attempts = 0;
    const maxAttempts = 25; // 25 * 300ms = 7.5s max

    const interval = setInterval(() => {
      attempts++;
      const items = getVisibleEmailItems();
      if (items.length > 0) {
        clearInterval(interval);
        const isInbox = items[0].type === 'inbox_row';

        if (isInbox) {
          // Returning to inbox: NEVER rescan if already evaluated
          if (hasScannedInbox && inboxEvaluatedCache.length > 0) {
            evaluatedEmails = [...inboxEvaluatedCache];
            items.forEach((item, idx) => {
              const cached = inboxEvaluatedCache[idx] || inboxEvaluatedCache.find(c => c.subject === item.subject);
              if (cached) {
                injectInlineRowBadge(item.domElement, cached);
              }
            });
            updateTriggerStatusFromResults(evaluatedEmails);
            renderPanel();
            return;
          }
          // First inbox scan on startup
          startSequentialScan(items);
        } else {
          // Opened Email Thread
          const threadKey = `${items[0].subject}_${items[0].sender}`;
          if (threadEvaluatedCache.has(threadKey)) {
            evaluatedEmails = [threadEvaluatedCache.get(threadKey)];
            updateTriggerStatusFromResults(evaluatedEmails);
            renderPanel();
            return;
          }
          startSequentialScan(items);
        }
      } else if (attempts >= maxAttempts) {
        clearInterval(interval);
      }
    }, 300);
  }

  function updateTriggerStatusFromResults(emails) {
    const finalThreats = emails.filter(e => e.is_phishing).length;
    const finalSafe = emails.length - finalThreats;

    if (finalThreats > 0) {
      updateTriggerStatus(`⚠️ ${finalThreats} Threat${finalThreats > 1 ? 's' : ''} • ${finalSafe} Safe`);
    } else {
      updateTriggerStatus(`✓ ${emails.length} Safe Email${emails.length > 1 ? 's' : ''}`);
    }
  }

  // Target both Inbox list rows (tr.zA) and Opened Email threads (div.a3s.aiL)
  function getVisibleEmailItems() {
    const validItems = [];
    const seenKeys = new Set();

    // 1. Check for Opened Email Conversation Thread (viewing specific email)
    const openThreads = document.querySelectorAll('div.adn.ads, div[role="listitem"] div.a3s.aiL, div[role="main"] .h7, div.gs');
    const mainSubjectEl = document.querySelector('h2.hP, div[role="main"] h2');
    const openEmailSubject = mainSubjectEl ? mainSubjectEl.textContent.trim() : '';

    if (openThreads.length > 0 && openEmailSubject) {
      openThreads.forEach((thread, tIdx) => {
        try {
          const bodyEl = thread.querySelector('.a3s.aiL, .a3s') || thread;
          const senderEl = thread.querySelector('span[email], span.gD, .zF');
          const sender = senderEl ? (senderEl.getAttribute('email') || senderEl.textContent.trim()) : '';
          const bodyText = bodyEl ? (bodyEl.innerText || bodyEl.textContent || '') : '';
          const links = extractRowUrls(bodyEl, bodyText);

          const key = `thread_${openEmailSubject}_${sender}_${links.length}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            validItems.push({
              domElement: thread,
              subject: openEmailSubject,
              sender: sender || 'Conversation Sender',
              snippet: bodyText.slice(0, 150),
              body: bodyText,
              links: links,
              type: 'open_thread'
            });
          }
        } catch (err) {}
      });

      if (validItems.length > 0) {
        return validItems;
      }
    }

    // 2. Check for Genuine Inbox List Rows (capped at 50)
    const rawRows = document.querySelectorAll('tr.zA');
    for (let i = 0; i < rawRows.length && validItems.length < 50; i++) {
      const row = rawRows[i];
      const subjectEl = row.querySelector('.bog, span.bqe, span[data-thread-id], .y6 span, .y6');
      const senderEl = row.querySelector('.zF, .yP, span[email], .yX span, .yW span, .bJ4');
      const snippetEl = row.querySelector('.y2, span.y2, .Zt');

      const subject = subjectEl ? subjectEl.textContent.trim() : '';
      const sender = senderEl ? (senderEl.getAttribute('email') || senderEl.textContent.trim()) : '';
      const snippet = snippetEl ? snippetEl.textContent.trim() : '';

      if (!subject && !sender && !snippet) continue;

      const links = extractRowUrls(row, `${subject} ${snippet}`);
      const key = `row_${subject}_${sender}_${snippet.slice(0, 25)}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      validItems.push({
        domElement: row,
        subject: subject || '(No Subject)',
        sender: sender || 'Unknown Sender',
        snippet: snippet,
        body: snippet,
        links: links,
        type: 'inbox_row'
      });
    }

    return validItems;
  }

  // Helper: Unwrap Google redirection URLs (google.com/url?q=...)
  function unwrapGoogleUrl(url) {
    if (!url) return '';
    try {
      if (url.includes('google.com/url?')) {
        const parsed = new URL(url);
        const target = parsed.searchParams.get('q') || parsed.searchParams.get('url');
        if (target) return decodeURIComponent(target);
      }
    } catch (e) {}
    return url;
  }

  // Helper: Validate if a URL is an external link target
  function isValidTargetUrl(url) {
    if (!url || typeof url !== 'string') return false;
    if (!url.startsWith('http://') && !url.startsWith('https://')) return false;

    const skipHosts = [
      'mail.google.com', 'contacts.google.com', 'workspace.google.com',
      'support.google.com', 'accounts.google.com', 'maps.google.com'
    ];
    try {
      const parsed = new URL(url);
      if (skipHosts.some(h => parsed.hostname === h || parsed.hostname.endsWith('.' + h))) {
        return false;
      }
      // Filter out Gmail's auto-generated physical address map linkifier
      if (parsed.hostname.includes('google.') && (parsed.pathname.startsWith('/maps') || parsed.searchParams.has('entry'))) {
        return false;
      }
    } catch (e) {
      return false;
    }
    return true;
  }

  // Extract all URLs and buttons from row DOM and text
  function extractRowUrls(element, textContent) {
    const links = new Set();

    if (element) {
      element.querySelectorAll('a[href], a[data-saferedirecturl], a[data-url], [data-action-url], form[action], area[href], [data-target-url]').forEach(el => {
        let href = el.getAttribute('data-saferedirecturl') ||
                   el.getAttribute('data-action-url') ||
                   el.getAttribute('data-target-url') ||
                   el.getAttribute('data-url') ||
                   el.getAttribute('href') ||
                   el.getAttribute('action') || '';
        
        href = unwrapGoogleUrl(href.trim());
        if (isValidTargetUrl(href)) {
          links.add(href);
        }
      });

      element.querySelectorAll('[onclick]').forEach(el => {
        const onclickStr = el.getAttribute('onclick') || '';
        if (onclickStr.includes('http')) {
          const match = onclickStr.match(/(https?:\/\/[^\s"'<>\)]+)/i);
          if (match && isValidTargetUrl(match[1])) {
            links.add(unwrapGoogleUrl(match[1]));
          }
        }
      });
    }

    if (textContent) {
      const urlRegex = /(https?:\/\/[^\s"'<>\)]+|www\.[^\s"'<>\)]+|[a-zA-Z0-9][-a-zA-Z0-9]*\.(?:com|org|net|xyz|top|io|co|in|info|biz|club|site|online|store|tech|app|dev|me|click|buzz|link|live)\b[^\s"'<>\)]*)/gi;
      const matches = textContent.match(urlRegex) || [];
      matches.forEach(rawUrl => {
        let clean = rawUrl.replace(/[.,;:!?)]+$/, '');
        if (!clean.startsWith('http://') && !clean.startsWith('https://')) {
          clean = 'https://' + clean;
        }
        clean = unwrapGoogleUrl(clean);
        if (isValidTargetUrl(clean)) {
          links.add(clean);
        }
      });
    }

    return Array.from(links);
  }

  // Sequential scan: Look into one email at a time, update DOM & drawer progressively
  async function startSequentialScan(emailItems) {
    if (isScanning) return;
    isScanning = true;
    evaluatedEmails = [];

    const total = emailItems.length;
    console.log(`%c[GmailShield] 🔍 Starting Single Scan on ${total} Visible Emails (Evaluating 1-by-1)`, "color: #3B82F6; font-weight: bold; font-size: 13px;");

    updateTriggerStatus(`Scanning 0/${total}...`);
    renderPanel();

    for (let i = 0; i < total; i++) {
      const item = emailItems[i];
      const extractedLinks = extractRowUrls(item.domElement, `${item.subject} ${item.snippet}`);

      const emailPayload = {
        id: `email_${i}_${Date.now()}`,
        subject: item.subject,
        sender: item.sender,
        snippet: item.snippet,
        body: item.snippet,
        links: extractedLinks
      };

      try {
        const response = await sendScanMessage(emailPayload, i === 0);
        if (response && response.success && response.email) {
          const evaluated = response.email;
          evaluated.domElement = item.domElement;
          evaluatedEmails.push(evaluated);

          // 1. Add inline row badge immediately
          injectInlineRowBadge(item.domElement, evaluated);

          // 2. Update status and panel progressively
          const doneCount = evaluatedEmails.length;
          const threatCount = evaluatedEmails.filter(e => e.is_phishing).length;
          const safeCount = doneCount - threatCount;

          if (threatCount > 0) {
            updateTriggerStatus(`Scanning ${doneCount}/${total} (${threatCount} ❌)`);
          } else {
            updateTriggerStatus(`Scanning ${doneCount}/${total}...`);
          }

          // 3. Log single email evaluation to console
          const statusIcon = evaluated.is_phishing ? '❌ PHISHING' : '✓ SAFE';
          const style = evaluated.is_phishing ? 'color: #EF4444; font-weight: bold;' : 'color: #10B981; font-weight: bold;';
          console.log(
            `%c[GmailShield (${doneCount}/${total})] %c${statusIcon}%c | "${evaluated.subject}" | From: ${evaluated.sender} | Links: ${evaluated.links.length}`,
            "color: #94A3B8;",
            style,
            "color: #FFFFFF;"
          );

          if (evaluated.links && evaluated.links.length > 0) {
            evaluated.links.forEach(l => {
              const lIcon = l.is_phishing ? '❌ PHISHING LINK' : '✓ SAFE LINK';
              const lStyle = l.is_phishing ? 'color: #EF4444;' : 'color: #10B981;';
              console.log(`   🔗 %c${lIcon} (${l.score}% Risk)%c -> ${l.url}`, lStyle, "color: #94A3B8;");
            });
          }

          // 4. Update the panel view live
          renderPanel();
        }
      } catch (err) {
        console.warn(`[GmailShield] Error evaluating email #${i + 1}:`, err);
      }

      // Small pause between evaluations for super-smooth UI updates
      await new Promise(r => setTimeout(r, 40));
    }

    isScanning = false;

    // Cache results so returning to inbox or reopening email is instant with 0 repeat scans
    if (emailItems[0] && emailItems[0].type === 'inbox_row') {
      inboxEvaluatedCache = [...evaluatedEmails];
      hasScannedInbox = true;
    } else if (emailItems[0] && emailItems[0].type === 'open_thread' && evaluatedEmails.length > 0) {
      const threadKey = `${emailItems[0].subject}_${emailItems[0].sender}`;
      threadEvaluatedCache.set(threadKey, evaluatedEmails[0]);
    }

    // Final status update
    const finalThreats = evaluatedEmails.filter(e => e.is_phishing).length;
    const finalSafe = evaluatedEmails.length - finalThreats;

    if (finalThreats > 0) {
      updateTriggerStatus(`⚠️ ${finalThreats} Threat${finalThreats > 1 ? 's' : ''} • ${finalSafe} Safe`);
    } else {
      updateTriggerStatus(`✓ ${evaluatedEmails.length} Safe Emails`);
    }

    console.log(`%c[GmailShield] ✨ Scan Complete! Evaluated ${evaluatedEmails.length} emails (${finalThreats} phishing, ${finalSafe} safe).`, "color: #10B981; font-weight: bold;");
    renderPanel();
  }

  // Wrapper for sending runtime message as Promise
  function sendScanMessage(emailPayload, isFirst = false) {
    return new Promise((resolve) => {
      extAPI.runtime.sendMessage({
        action: 'SCAN_SINGLE_GMAIL_EMAIL',
        email: emailPayload,
        reset: isFirst
      }, (response) => {
        resolve(response);
      });
    });
  }

  // Inject sleek inline badge into Gmail table rows
  function injectInlineRowBadge(rowEl, analysis) {
    if (!rowEl || !rowEl.parentNode) return;

    const existingBadge = rowEl.querySelector('.aps-gmail-inline-badge');
    if (existingBadge) existingBadge.remove();

    const isPhishing = analysis.is_phishing;
    const badge = document.createElement('span');
    badge.className = `aps-gmail-inline-badge ${isPhishing ? 'aps-danger' : 'aps-safe'}`;

    if (isPhishing) {
      badge.innerHTML = `<span class="aps-badge-icon">❌</span> <span class="aps-badge-text">PHISHING (${analysis.score}%)</span>`;
      badge.title = `AI Phishing Shield Alert: ${analysis.emailExplanation || 'Suspicious signals detected'}`;
    } else {
      badge.innerHTML = `<span class="aps-badge-icon">✓</span> <span class="aps-badge-text">SAFE</span>`;
      badge.title = 'AI Phishing Shield: Verified Legitimate Email';
    }

    const subjectContainer = rowEl.querySelector('.bog, .y6, span[data-thread-id]') || rowEl.querySelector('.yX') || rowEl;
    if (subjectContainer && subjectContainer.parentNode) {
      subjectContainer.parentNode.insertBefore(badge, subjectContainer.nextSibling);
    }
  }

  // Update collapsed trigger pill text
  function updateTriggerStatus(textHtml) {
    const badgeCount = document.getElementById('aps-gmail-badge-count');
    if (badgeCount) {
      badgeCount.innerHTML = textHtml;
    }
  }

  // Create Floating Gmail Shield Widget
  function createFloatingPanel() {
    if (document.getElementById('ai-gmail-shield-widget')) return;

    panelContainer = document.createElement('div');
    panelContainer.id = 'ai-gmail-shield-widget';
    panelContainer.className = 'aps-gmail-widget-root';

    // Collapsed Pill Button
    const triggerBtn = document.createElement('div');
    triggerBtn.className = 'aps-gmail-trigger-btn';
    triggerBtn.id = 'aps-gmail-trigger-btn';
    triggerBtn.innerHTML = `
      <div class="aps-trigger-icon">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
          <path d="M12 2L3 6V11C3 16.55 6.84 21.74 12 23C17.16 21.74 21 16.55 21 11V6L12 2Z" fill="url(#gmailShieldGrad)" stroke="#3B82F6" stroke-width="1.5"/>
          <path d="M12 7L14.5 11.5H18L15 14L16.5 18L12 15.5L7.5 18L9 14L6 11.5H9.5L12 7Z" fill="#FFFFFF"/>
          <defs>
            <linearGradient id="gmailShieldGrad" x1="3" y1="2" x2="21" y2="23" gradientUnits="userSpaceOnUse">
              <stop stop-color="#2563EB"/>
              <stop offset="1" stop-color="#1D4ED8"/>
            </linearGradient>
          </defs>
        </svg>
      </div>
      <div class="aps-trigger-info">
        <span class="aps-trigger-title">Gmail Phishing Shield</span>
        <span class="aps-trigger-status" id="aps-gmail-badge-count">Initializing...</span>
      </div>
    `;

    triggerBtn.addEventListener('click', () => {
      isPanelExpanded = !isPanelExpanded;
      updatePanelExpandedState();
    });

    // Main Expanded Drawer Card
    const panelCard = document.createElement('div');
    panelCard.className = 'aps-gmail-card hidden';
    panelCard.id = 'aps-gmail-card';

    panelContainer.appendChild(triggerBtn);
    panelContainer.appendChild(panelCard);
    (document.body || document.documentElement).appendChild(panelContainer);
  }

  function updatePanelExpandedState() {
    const card = document.getElementById('aps-gmail-card');
    const trigger = document.getElementById('aps-gmail-trigger-btn');
    if (!card || !trigger) return;

    if (isPanelExpanded) {
      card.classList.remove('hidden');
      trigger.classList.add('aps-active');
    } else {
      card.classList.add('hidden');
      trigger.classList.remove('aps-active');
    }
  }

  // Render Full Email List with Subjects, Ticks/Crosses, and Links Sub-list
  function renderPanel() {
    const card = document.getElementById('aps-gmail-card');
    if (!card) return;

    const emails = evaluatedEmails;
    const total = emails.length;
    const phishingList = emails.filter(e => e.is_phishing);
    const safeList = emails.filter(e => !e.is_phishing);
    const phishingCount = phishingList.length;

    let emailItemsHtml = '';
    if (emails.length === 0) {
      emailItemsHtml = `<div class="aps-empty-state">${isScanning ? 'Evaluating emails one by one...' : 'No emails scanned yet.'}</div>`;
    } else {
      emails.forEach((email) => {
        const isPhishing = email.is_phishing;
        const statusIcon = isPhishing ? '❌' : '✓';
        const statusClass = isPhishing ? 'aps-status-danger' : 'aps-status-safe';
        const statusLabel = isPhishing ? 'PHISHING THREAT' : 'SAFE EMAIL';

        // Links sub-list HTML
        let linksHtml = '';
        if (email.links && email.links.length > 0) {
          linksHtml += `<div class="aps-email-links-box">
            <div class="aps-links-heading">🔗 Contained Links & Buttons (${email.links.length}):</div>
            <div class="aps-links-list">`;

          email.links.forEach(link => {
            const isLinkPhishing = link.is_phishing;
            const linkIcon = isLinkPhishing ? '❌' : '✓';
            const linkClass = isLinkPhishing ? 'aps-link-danger' : 'aps-link-safe';
            const linkScore = link.score || (isLinkPhishing ? 85 : 10);

            linksHtml += `
              <div class="aps-link-item ${linkClass}">
                <div class="aps-link-icon">${linkIcon}</div>
                <div class="aps-link-details">
                  <span class="aps-link-url" title="${link.url}">${escapeHtml(link.url)}</span>
                  <span class="aps-link-meta">${isLinkPhishing ? `Phishing Risk: ${linkScore}% (phishing_model.pkl)` : `Verified Safe (${100 - linkScore}%)`}</span>
                </div>
              </div>
            `;
          });

          linksHtml += `</div></div>`;
        }

        emailItemsHtml += `
          <div class="aps-email-row ${isPhishing ? 'aps-email-danger' : 'aps-email-safe'}">
            <div class="aps-email-header">
              <div class="aps-email-status-badge ${statusClass}">
                <span class="aps-status-symbol">${statusIcon}</span>
                <span class="aps-status-name">${statusLabel}</span>
              </div>
              <span class="aps-email-score">${email.score}% Risk</span>
            </div>

            <div class="aps-email-subject">
              <strong>Subject:</strong> ${escapeHtml(email.subject)}
            </div>

            <div class="aps-email-sender">
              <span>From:</span> ${escapeHtml(email.sender)}
            </div>

            ${email.emailExplanation ? `<div class="aps-email-explanation">${escapeHtml(email.emailExplanation)}</div>` : ''}

            ${linksHtml}
          </div>
        `;
      });
    }

    card.innerHTML = `
      <div class="aps-card-top">
        <div class="aps-card-brand">
          <div class="aps-card-shield">🛡️</div>
          <div>
            <h3>Gmail Phishing Shield</h3>
            <p>AI Email & Link Verification Engine</p>
          </div>
        </div>
        <div class="aps-card-top-actions">
          <button id="aps-rescan-btn" class="aps-btn-icon" title="Rescan Visible Emails" ${isScanning ? 'disabled' : ''}>🔄</button>
          <button id="aps-close-panel-btn" class="aps-btn-icon" title="Minimize Panel">&times;</button>
        </div>
      </div>

      <div class="aps-stats-summary">
        <div class="aps-stat-box">
          <span class="aps-stat-num">${total}</span>
          <span class="aps-stat-label">Scanned</span>
        </div>
        <div class="aps-stat-box aps-stat-safe">
          <span class="aps-stat-num">✓ ${safeList.length}</span>
          <span class="aps-stat-label">Legitimate</span>
        </div>
        <div class="aps-stat-box aps-stat-danger">
          <span class="aps-stat-num">❌ ${phishingCount}</span>
          <span class="aps-stat-label">Phishing</span>
        </div>
      </div>

      <div class="aps-email-list-container">
        ${emailItemsHtml}
      </div>

      <div class="aps-card-footer">
        <span>Powered by phishing_model.pkl & AI Classifier</span>
      </div>
    `;

    setTimeout(() => {
      const rescanBtn = card.querySelector('#aps-rescan-btn');
      const closeBtn = card.querySelector('#aps-close-panel-btn');

      if (rescanBtn) {
        rescanBtn.addEventListener('click', () => {
          if (isScanning) return;
          const items = getVisibleEmailItems();
          if (items.length > 0) {
            if (items[0].type === 'inbox_row') {
              hasScannedInbox = false;
              inboxEvaluatedCache = [];
            } else if (items[0].type === 'open_thread') {
              const threadKey = `${items[0].subject}_${items[0].sender}`;
              threadEvaluatedCache.delete(threadKey);
            }
            startSequentialScan(items);
          }
        });
      }

      if (closeBtn) {
        closeBtn.addEventListener('click', () => {
          isPanelExpanded = false;
          updatePanelExpandedState();
        });
      }
    }, 50);
  }

  function escapeHtml(str) {
    if (!str) return '';
    return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");
  }
})();

