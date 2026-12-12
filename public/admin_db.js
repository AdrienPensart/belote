angular.module('meltdownAdminDb', [])
    .factory('myHttpInterceptor', function ($q) {
        return {
            request: function (config) {
                config.headers['Authorization'] = (localStorage.getItem('token') || '').trim();
                return config;
            },
            response: function (response) {
                return response;
            },
            responseError: function (rejection) {
                if (rejection.status === 401) {
                    localStorage.removeItem('token');
                    window.location.href = '/login';
                }
                if (rejection.status === 403) {
                    window.location.href = '/';
                }
                console.error('Error response intercepted:', rejection);
                return $q.reject(rejection);
            }
        };
    })
    .config(function ($httpProvider) {
        $httpProvider.interceptors.push('myHttpInterceptor');
    })
    .controller('AdminDbCtrl', ['$http', '$q', function ($http, $q) {
        var PAGE_SIZE = 100;
        var vm = this;
        vm.tables = [];
        vm.page = null;
        vm.loading = true;
        vm.busy = false;
        vm.message = '';
        vm.error = false;
        vm.warnings = [];

        function report(message, isError, warnings) {
            vm.message = message;
            vm.error = !!isError;
            vm.warnings = warnings || [];
        }

        vm.loadTables = function () {
            return $http.get('/admin/db/tables').then(function (resp) {
                vm.tables = resp.data;
                vm.loading = false;
            }).catch(function () {
                vm.loading = false;
            });
        };

        vm.loadPage = function (table, offset) {
            $http.get('/admin/db/rows', { params: { table: table, limit: PAGE_SIZE, offset: offset } }).then(function (resp) {
                vm.page = resp.data;
            });
        };

        vm.openTable = function (table) { vm.loadPage(table, 0); };
        vm.previousPage = function () { vm.loadPage(vm.page.table, Math.max(vm.page.offset - PAGE_SIZE, 0)); };
        vm.nextPage = function () { vm.loadPage(vm.page.table, vm.page.offset + PAGE_SIZE); };

        vm.display = function (value) {
            if (value === null) return 'NULL';
            if (typeof value === 'object') return '[blob]';
            return value;
        };

        // The export needs the Authorization header, so it is fetched then handed to the browser as a file.
        vm.exportDb = function (format) {
            vm.busy = true;
            $http.get('/admin/db/export', { params: { format: format }, responseType: 'blob' }).then(function (resp) {
                var disposition = resp.headers('Content-Disposition') || '';
                var match = /filename="([^"]+)"/.exec(disposition);
                var link = document.createElement('a');
                link.href = URL.createObjectURL(resp.data);
                link.download = match ? match[1] : (format === 'schema' ? 'belote-schema.sql' : 'belote-backup.' + format);
                document.body.appendChild(link);
                link.click();
                link.remove();
                URL.revokeObjectURL(link.href);
                report((format === 'schema' ? 'Schéma téléchargé : ' : 'Sauvegarde téléchargée : ') + link.download, false);
            }).catch(function () {
                report("L'export a échoué.", true);
            }).finally(function () {
                vm.busy = false;
            });
        };

        vm.importDb = function () {
            var file = document.getElementById('backupFile').files[0];
            if (!file) {
                report('Choisissez un fichier de sauvegarde.', true);
                return;
            }
            if (!confirm('Remplacer TOUTES les données actuelles par le contenu de ' + file.name + ' ?')) return;
            vm.busy = true;
            // $q.when keeps the file read inside Angular's digest cycle
            $q.when(file.text()).then(function (content) {
                return $http.post('/admin/db/import', content, {
                    headers: { 'Content-Type': 'text/plain' },
                    transformRequest: angular.identity
                });
            }).then(function (resp) {
                var counts = Object.keys(resp.data.imported).map(function (table) {
                    return table + ' : ' + resp.data.imported[table];
                }).join(', ');
                report('Restauration terminée (' + counts + ').', false, resp.data.warnings);
                vm.page = null;
                return vm.loadTables();
            }).catch(function (rejection) {
                var detail = rejection && rejection.data && rejection.data.message ? rejection.data.message : 'erreur inconnue';
                report('La restauration a échoué : ' + detail, true);
            }).finally(function () {
                vm.busy = false;
            });
        };

        vm.loadTables();
    }]);
