// ==UserScript==
// @name         Wallitify demo wallet (raw API)
// @namespace    wallitify-examples
// @version      0.1.0
// @description  Registers a demo wallet using the raw window.wallitify API — no SDK, no deps.
// @match        *://*/*
// @run-at       document-start
// @grant        none
// ==/UserScript==
//
// This is the minimal contract any provider can implement; the SDK just wraps
// it. See docs/WALLET_API.md.

(function () {
  "use strict";

  var DEMO_ACCOUNTS = ["0xdEMO000000000000000000000000000000000001"];

  function waitForApi(cb, deadline) {
    if (window.wallitify && window.wallitify.apiVersion === 1) return cb(window.wallitify);
    if (Date.now() > deadline) return;
    setTimeout(function () { waitForApi(cb, deadline); }, 50);
  }

  waitForApi(function (api) {
    var session = api.register({ name: "Demo Userscript Wallet" });
    session.ack.then(function (info) {
      console.log("[demo-wallet] registered as", info.walletId);
    });

    session.port.onmessage = function (event) {
      var req = event.data;
      if (!req || typeof req.id !== "string") return;
      switch (req.kind) {
        case "getAccounts":
          session.port.postMessage({ id: req.id, result: DEMO_ACCOUNTS });
          break;
        case "signMessage":
          // Demo only — a real wallet signs with a real key.
          session.port.postMessage({ id: req.id, result: "0xdeadbeefsigned" });
          break;
        default:
          session.port.postMessage({
            id: req.id,
            error: { code: 4200, message: "unsupported: " + req.kind },
          });
      }
    };
    session.port.start();
  }, Date.now() + 2000);
})();
