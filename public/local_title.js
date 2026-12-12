// Prefixes the tab title with "[local]" when the site is not served from production,
// so a dev tab can be told apart from the production one.
(function () {
    var host = window.location.hostname;
    var isLocal = host === 'localhost' || host === '[::1]' || /\.local$/.test(host) ||
        /^(127|10)\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host);
    if (isLocal) {
        document.title = '[local] ' + document.title;
    }
})();
