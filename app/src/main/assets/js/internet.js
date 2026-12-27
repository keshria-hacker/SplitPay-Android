// Only a local order explicitly shared by the merchant gets a public copy.
// The native client binds its encrypted publishing key to one HTTPS origin.
const InternetCheckout = (() => {
  const bridge = window.SplitPayGateway;
  const supported = typeof bridge?.internetOrigin === 'function';
  let origin = supported ? bridge.internetOrigin() : '';
  const busy = new Set();
  let lastSync = '', nextSync = 0;
  const random = bytes => Array.from(crypto.getRandomValues(new Uint8Array(bytes)),
    b => b.toString(16).padStart(2, '0')).join('');
  const current = id => Gateway.isLocalHost() && Gateway.merchantOrder()?.id === id;
  const closed = order => ['CANCELLED', 'RECONCILED'].includes(order.status);
  const blocked = order => order.parts.flatMap((p,i) => p.status === 'PENDING' ? [] : [i]);

  let fromOrder = false;

  function setup() {
    $('net-setup').hidden = !supported;
    $('net-pair').hidden = !!origin;
    $('net-disconnect').hidden = !origin;
    setText('net-status', origin ? 'Connected to ' + new URL(origin).hostname : 'One-time setup for internet links');
  }

  function generateKey() {
    $('net-key').value = random(32);
    copyTextSafe($('net-key').value, 'Private setup key copied. Keep it secret.');
  }

  async function pair() {
    const url = $('net-url').value.trim().toLowerCase().replace(/\/$/, '');
    const key = $('net-key').value.trim();
    if (!/^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/.test(url) || !/^[a-f0-9]{64}$/.test(key)) {
      setText('net-status', 'Enter the full HTTPS Worker address and the 64-character setup key.');
      return;
    }
    $('net-connect').disabled = true;
    setText('net-status', 'Checking your host…');
    try {
      await Gateway.internetPair(url, key);
      origin = url;
      $('net-key').value = '';
      setup();
      $('net-setup').open = false;
      Gateway.renderMerchantOrder();
      if (fromOrder) closeSettings();
      toast('Internet host connected');
    } catch (e) { setText('net-status', e.message); }
    finally { $('net-connect').disabled = false; }
  }

  async function forget() {
    if (!await appConfirm('Disconnect host?', 'Existing links stay live until expiry. Close them first to stop access immediately.', 'Disconnect', 'Keep')) return;
    bridge.internetForget();
    origin = '';
    setup();
    Gateway.renderMerchantOrder();
  }

  function recordReports(order, reports) {
    if (!Array.isArray(reports) || reports.some(i => !Number.isInteger(i) || !order.parts[i]))
      throw new Error('Invalid host response');
    Gateway.applyHostEvents(reports.map(i => ({ type: 'claim', orderId: order.id, partNo: i+1 })));
    const updated = LocalHost.get(order.id);
    if (reports.some(i => updated.parts[i].status === 'PENDING'))
      throw new Error('Report not saved. Check phone storage.');
    return updated;
  }

  function render(order) {
    const link = order.internet;
    if ($('net-panel').dataset.order !== order.id) {
      $('net-panel').dataset.order = order.id;
      setText('net-info', link ? 'Checking link…' : '');
      lastSync = '';
    }
    $('net-panel').hidden = !supported || !order.local || (!link && (closed(order) || order.partsObserved === order.parts.length));
    if ($('net-panel').hidden) return;
    setup();
    const expired = link?.finished || (link?.expires && link.expires <= Date.now());
    $('net-share').hidden = closed(order) || !!expired || order.partsObserved === order.parts.length;
    $('net-share').disabled = busy.has(order.id);
    $('net-stop').hidden = !link;
    $('net-stop').disabled = busy.has(order.id);
    setText('net-stop', expired ? 'Remove expired link' : 'Close internet link');
    setText('net-share', !origin ? 'Set up internet link' : link?.expires ? 'Share link again' : 'Share internet link');
    if (busy.has(order.id)) return;
    if (!link) {
      setText('net-info', 'For customers on any network. Opens in a browser without installing SplitPay.');
      return;
    }
    if (link.origin !== origin) {
      $('net-share').disabled = !!origin;
      $('net-stop').disabled = true;
      setText('net-info', 'Reconnect the original host to check reports or close this link.');
      return;
    }
    const key = link.token + ':' + order.status + ':' + blocked(order).join(',');
    if (lastSync !== key || Date.now() >= nextSync) {
      lastSync = key;
      nextSync = Date.now() + 10000;
      if (closed(order)) stop(order);
      else if (link.expires && !link.finished) sync(order);
      else setText('net-info', link.finished ? 'Expired. Check your bank before creating another request.' :
        'Publication unconfirmed. Retry sharing to check the same request.');
    }
  }

  function send(order, link) {
    if (!current(order.id) || !$('scm3').classList.contains('active')) return;
    const url = link.origin + '/#' + link.token;
    if (window.AndroidBridge?.shareText)
      window.AndroidBridge.shareText('Private SplitPay request. Check each UPI ID before paying.\n' + url);
    else copyTextSafe(url, 'Private link copied');
  }

  async function share() {
    if (!origin) {
      openSettings();
      fromOrder = true;
      $('net-setup').open = true;
      $('net-setup').scrollIntoView({ block: 'start' });
      return;
    }
    const order = Gateway.merchantOrder();
    if (!order?.local || closed(order) || busy.has(order.id)) return;
    if (!order.internet && !await appConfirm('Share this bill online?',
      'Your host receives the business name, UPI IDs and amounts for up to 24 hours. Anyone with the link can view and report parts for 30 minutes. Send it privately.', 'Create link', 'Cancel')) return;
    if (!current(order.id)) return;
    try { await sync(LocalHost.get(order.id), true); }
    catch (e) { toast(e.message, true); }
  }

  async function sync(order, sharing = false) {
    if (busy.has(order.id) || closed(order)) return;
    busy.add(order.id);
    render(order);
    let message;
    try {
      let link = order.internet;
      if (!link) {
        if (!sharing) return;
        if (typeof LanHost !== 'undefined' && LanHost.isRunning()) {
          throw new Error('Stop Wi-Fi sharing before publishing an internet link.');
        }
        link = { token: random(24), origin };
        LocalHost.setInternet(order.id, link); // persist before the first network call
      }
      const body = { token: link.token, blocked: blocked(order) };
      if (!link.expires) {
        body.name = order.merchant.name;
        body.parts = order.parts.map(p => ({ vpa: p.accountVpa, amount: p.amountPaise / 100 }));
      }
      if (sharing) setText('net-info', 'Checking your internet link…');
      const data = await Gateway.internetCall(link.origin, link.expires ? 'sync' : 'publish', body);
      const fresh = LocalHost.get(order.id);
      if (fresh.internet?.token !== link.token || closed(fresh)) return;
      if (!Number.isSafeInteger(data?.expires)) throw new Error('Invalid host response');
      const updated = recordReports(fresh, data.reports);
      if (!link.expires || data.expired) {
        link = { ...link, expires: data.expires, finished: !!data.expired };
        LocalHost.setInternet(order.id, link);
      }
      message = data.expired ? 'Expired. Check your bank before requesting a balance.' :
        'Live until ' + new Date(data.expires).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}) +
        ' · Keep this order open for reports. Check your bank before delivery.';
      if (sharing && !data.expired && updated.partsObserved < updated.parts.length) send(order, link);
    } catch (e) {
      if (e.status === 404 && e.message === 'Request unavailable' && order.internet?.expires) {
        LocalHost.setInternet(order.id, { ...order.internet, finished: true });
        message = 'Link unavailable. Check your bank before requesting any balance.';
      } else message = 'Could not sync. ' + e.message + ' Check your bank before retrying.';
    } finally {
      busy.delete(order.id);
      const latest = LocalHost.get(order.id);
      if (latest.internet && closed(latest)) {
        await stop(latest);
        return;
      }
      if (current(order.id)) {
        nextSync = Date.now() + 10000;
        if (message) setText('net-info', message);
        await Gateway.gwRefresh();
      }
    }
  }

  async function stop(order = Gateway.merchantOrder()) {
    if (!order?.internet || busy.has(order.id)) return;
    busy.add(order.id);
    if (current(order.id)) render(order);
    try {
      const { origin, token } = order.internet;
      try {
        const result = await Gateway.internetCall(origin, 'close', { token });
        if (!result?.closed) throw new Error('No closure confirmation');
        if (!closed(order)) recordReports(order, result.reports);
      } catch (e) {
        if (![404,410].includes(e.status) || !['Request unavailable','Link expired'].includes(e.message)) throw e;
      }
      LocalHost.setInternet(order.id, null);
      toast('Internet link closed');
    } catch (_) {
      if (current(order.id)) setText('net-info', 'Link may still be live. Reconnect and close it again.');
      toast('Internet link closure unconfirmed', true);
    } finally {
      busy.delete(order.id);
      if (current(order.id)) {
        nextSync = Date.now() + 10000;
        await Gateway.gwRefresh();
      }
    }
  }

  setup();
  return { render, share, pair, generateKey, stop, forget,
    settingsClosed() { fromOrder = false; },
    clear() {
      if (supported) bridge.internetForget();
      origin = '';
      $('net-key').value = $('net-url').value = '';
      setup();
    },
  };
})();
