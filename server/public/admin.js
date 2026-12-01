/* SplitPay gateway console — progressive enhancement only.
 *
 * Every page works without this file. It adds three conveniences:
 *   1. choosing a statement file loads it into the paste box
 *   2. [data-autosubmit] selects submit their form on change
 *   3. forms with [data-confirm] ask before destroying anything
 */

(function () {
  'use strict';

  var MAX_STATEMENT_BYTES = 256 * 1024;

  function loadStatement(input) {
    var target = document.getElementById(input.getAttribute('data-target') || '');
    if (!target) return;
    var file = input.files && input.files[0];
    if (!file) return;
    if (file.size > MAX_STATEMENT_BYTES) {
      window.alert('That file is larger than 256 KB. Export a shorter date range.');
      input.value = '';
      return;
    }
    var reader = new FileReader();
    reader.onload = function () {
      target.value = String(reader.result || '');
      target.focus();
    };
    reader.onerror = function () {
      window.alert('Could not read that file.');
    };
    reader.readAsText(file);
  }

  document.addEventListener('change', function (event) {
    var el = event.target;
    if (!el || !el.getAttribute) return;
    if (el.type === 'file' && el.getAttribute('data-target')) loadStatement(el);
    if (el.getAttribute('data-autosubmit') !== null && el.form) el.form.submit();
  });

  document.addEventListener('submit', function (event) {
    var form = event.target;
    if (!form || !form.getAttribute) return;
    var message = form.getAttribute('data-confirm');
    if (message && !window.confirm(message)) event.preventDefault();
  });
})();
