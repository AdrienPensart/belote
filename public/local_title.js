// Prefixes the tab title with "[local]" when the site is not served from production,
// so a dev tab can be told apart from the production one.
// Production is always reached through a domain name: an IP address (including 0.0.0.0, which
// is the URL `cf dev --ip 0.0.0.0` prints), a bare machine name or a .local/.localhost name is a dev server.
(function () {
    var host = window.location.hostname;
    var isIp = /^\d+(\.\d+){3}$/.test(host) || host.indexOf(':') !== -1;
    var isLocal = isIp || host.indexOf('.') === -1 || /\.(local|localhost)$/.test(host);
    // also read by the admin page to show its local-only test helpers
    window.isLocalSite = isLocal;
    if (isLocal) {
        document.title = '[local] ' + document.title;
    }
})();
