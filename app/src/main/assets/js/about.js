/* ════════════════════════════════════════════════════════════════════
   about.js — SplitPay v3.0
   About modal: open/close, tab switching, MDR savings calculator,
   keyboard trap, and swipe-to-close.
   ════════════════════════════════════════════════════════════════════ */

'use strict';

/* ── open / close ──────────────────────────────────────────────────── */

function openAbout() {
  const modal = document.getElementById('about-modal');
  if (!modal) return;

  modal.classList.remove('hide');
  modal.classList.add('show');
  document.body.style.overflow = 'hidden';

  aboutTab('how');
  updateSavingsCalc();

  // Focus selected tab button for keyboard nav
  requestAnimationFrame(() => {
    const firstTab = modal.querySelector('.at.on');
    if (firstTab) firstTab.focus();
  });

  // Keyboard trap
  modal.addEventListener('keydown', _aboutKeydown);
}

function closeAbout() {
  const modal = document.getElementById('about-modal');
  if (!modal) return;

  modal.classList.remove('show');
  modal.classList.add('hide');
  document.body.style.overflow = '';
  modal.removeEventListener('keydown', _aboutKeydown);

  // Return focus to the about button
  const btn = document.getElementById('about-btn');
  if (btn) btn.focus();
}

function _aboutKeydown(e) {
  if (e.key === 'Escape') { closeAbout(); return; }

  // Tab trap — keep focus inside modal
  const focusable = document.getElementById('about-modal')
    .querySelectorAll('button, a, input, select, textarea, [tabindex]:not([tabindex="-1"]), details, summary');
  const first = focusable[0];
  const last  = focusable[focusable.length - 1];
  if (e.key === 'Tab') {
    if (e.shiftKey) {
      if (document.activeElement === first) { e.preventDefault(); last.focus(); }
    } else {
      if (document.activeElement === last)  { e.preventDefault(); first.focus(); }
    }
  }
}

/* ── tab switching ─────────────────────────────────────────────────── */

const _TABS = ['about', 'how', 'faq', 'privacy', 'update'];

function aboutTab(name) {
  if (!_TABS.includes(name)) return;

  _TABS.forEach(t => {
    const btn   = document.getElementById('at-' + t);
    const panel = document.getElementById('ap-' + t);
    const active = t === name;
    if (btn)   { btn.classList.toggle('on', active); btn.setAttribute('aria-selected', active); }
    if (panel) { panel.style.display = active ? 'block' : 'none'; }
  });

  // Run calculator when about tab activates
  if (name === 'about') updateSavingsCalc();
}

/* ── MDR savings calculator ────────────────────────────────────────── */

// MDR_RATE / MDR_THRESHOLD / MAX_PART and mdrFeeFor() all live in
// state.js now (the single source of truth), so the About calculator and
// the receipt always show the same capped savings figure.

function updateSavingsCalc() {
  const input  = document.getElementById('asb-amt');
  const result = document.getElementById('asb-result');
  if (!input || !result) return;

  const raw = parseFloat(input.value);
  if (!raw || isNaN(raw) || raw <= 0) {
    result.innerHTML = '';
    return;
  }
  const amount = Math.round(raw);

  const parts   = Math.ceil(amount / MAX_PART);
  const mdrFee  = mdrFeeFor(amount).toFixed(2);

  if (amount < MDR_THRESHOLD) {
    result.innerHTML = `
      <div class="asb-no-mdr">
        <svg class="icn icn-sm" style="display:inline-block;" aria-hidden="true"><use href="#ic-check"/></svg>
        ₹${fmt(amount)} is under ₹2,000 — one part is enough.
      </div>`;
    return;
  }

  result.innerHTML = `
    <div class="asb-row asb-result-row">
      <span>Example fee on total</span>
      <span class="asb-bad">₹${mdrFee} <small>(0.4%)</small></span>
    </div>
    <div class="asb-row asb-result-row">
      <span>Example fee on parts</span>
      <span class="asb-good">₹0.00</span>
    </div>
    <div class="asb-row asb-result-row">
      <span>Parts needed</span>
      <span class="asb-neutral">${parts} × up to ₹${MAX_PART.toLocaleString('en-IN')}</span>
    </div>
    <div class="asb-row asb-save-row">
      <span>Estimated difference</span>
      <strong class="asb-save-amt">₹${mdrFee}</strong>
    </div>
    <div class="asb-note">Illustration only. Actual merchant fees may differ.</div>`;
}

/* ── Inline MDR hint on amount screen ──────────────────────────────── */
// Called from events.js / input listener — updates the hint below the chips

function updateMdrHint(rawAmount) {
  const hint = document.getElementById('mdr-hint');
  if (!hint) return;

  const amount = parseFloat(rawAmount);
  if (!amount || isNaN(amount) || amount <= 0) {
    hint.style.display = 'none';
    return;
  }

  hint.style.display = 'flex';

  if (amount < MDR_THRESHOLD) {
    hint.className = 'mdr-hint mdr-ok';
    hint.innerHTML = `
      <svg class="icn icn-sm" style="display:inline-block;flex-shrink:0;" aria-hidden="true"><use href="#ic-check"/></svg>
      You can pay this in one part.`;
    return;
  }

  const parts  = Math.ceil(amount / MAX_PART);


  hint.className = 'mdr-hint mdr-split';
  hint.innerHTML = `
    <svg class="icn icn-sm" style="display:inline-block;flex-shrink:0;" aria-hidden="true"><use href="#ic-bolt"/></svg>
    Review <strong>${parts} parts</strong> before paying.`;
}

/* ── helper ────────────────────────────────────────────────────────── */

function fmt(n) {
  return Number(n).toLocaleString('en-IN');
}

// Canonical repository, in one place. The project was renamed from
// "SplitPay" to "SplitPay-Android": GitHub still 301-redirects the old
// paths, but both URLs below use the new slug so the update check never
// depends on that redirect surviving — or on nobody claiming the old name.
const REPO_SLUG = 'keshria-hacker/SplitPay-Android';
const REPO_WEB  = 'https://github.com/' + REPO_SLUG;

function checkForUpdates() {
  const status = document.getElementById('update-status');
  const button = document.getElementById('check-update-btn');
  const download = document.getElementById('update-download-btn');
  const apiUrl = 'https://api.github.com/repos/' + REPO_SLUG + '/releases/latest';
  const releaseUrl = REPO_WEB + '/releases/latest';

  if (!status || !button) return;
  button.disabled = true;
  button.textContent = 'Checking GitHub…';
  if (download) download.style.display = 'none';
  status.textContent = 'Fetching the latest release…';

  fetch(apiUrl, { headers: { Accept: 'application/vnd.github+json' } })
    .then(response => {
      if (!response.ok) throw new Error(`GitHub returned ${response.status}`);
      return response.json();
    })
    .then(release => {
      const tag = typeof release.tag_name === 'string' ? release.tag_name : 'latest release';
      const asset = Array.isArray(release.assets)
        ? release.assets.find(item => typeof item.browser_download_url === 'string' &&
          /\.apk$/i.test(item.name || ''))
        : null;
      const url = asset?.browser_download_url || release.html_url || releaseUrl;
      status.textContent = `Latest available: ${tag}. Tap “Download latest version” to get it.`;
      if (download) {
        download.href = url;
        download.style.display = 'inline-flex';
      }
    })
    .catch(() => {
      status.textContent = 'Could not check GitHub. Open Releases to check manually.';
      if (download) {
        download.href = releaseUrl;
        download.style.display = 'inline-flex';
      }
    })
    .finally(() => {
      button.disabled = false;
      button.textContent = 'Check again';
    });
}

function openGitHubRepo() {
  const url = REPO_WEB;
  if (window.AndroidBridge && typeof window.AndroidBridge.checkForUpdates === 'function') {
    window.AndroidBridge.checkForUpdates(url);
  } else {
    window.open(url, '_blank', 'noopener');
  }
}

function downloadLatest(event) {
  const link = event?.currentTarget;
  const url = link?.href;
  if (!url || url === window.location.href || url === '#') return;
  if (window.AndroidBridge && typeof window.AndroidBridge.checkForUpdates === 'function') {
    event.preventDefault();
    window.AndroidBridge.checkForUpdates(url);
  }
}

document.getElementById('offline-doc').addEventListener('toggle', async function () {
  const output = this.querySelector('pre');
  if (!this.open || output.dataset.loaded) return;
  try {
    const response = await fetch('README.md');
    if (!response.ok) throw new Error();
    output.textContent = await response.text();
    output.dataset.loaded = '1';
  } catch (_) {
    output.textContent = 'The full README is bundled with the Android app.';
  }
});
