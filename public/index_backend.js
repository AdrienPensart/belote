angular.module('meltdownAdmin', [])
  .factory('myHttpInterceptor', function ($q) {
    return {
      'request': function (config) {
        config.headers['Authorization'] = (localStorage.getItem('token') || '').trim();
        return config;
      },
      // Optional method to handle successful responses
      response: function (response) {
        // Do something with the successful response
        // For example, modify data, add properties, or log
        return response; // Always return the response or a promise resolving to it
      },

      // Optional method to handle error responses
      responseError: function (rejection) {
        // Do something with the error response
        // For example, display error messages, redirect to login, or retry
        if (rejection.status === 401) {
          localStorage.removeItem('token');
          window.location.href = '/login';
        }
        if (rejection.status === 403) {
          window.location.href = '/';
        }
        console.error('Error response intercepted:', rejection);
        return $q.reject(rejection); // Always return a rejected promise
      }
    };
  })
  .config(function ($httpProvider) {
    $httpProvider.interceptors.push('myHttpInterceptor');
  })
  .controller('AdminCtrl', ['$http', '$timeout', '$scope', function ($http, $timeout, $scope) {
    const vm = this;
    vm.username = '';
    vm.pseudosSelected = [];
    vm.tables = [];
    vm.users = [];
    vm.newUser = { pseudo: '', email: '', password: '', admin: false, ready: false, canPlayTarot: false, canPlayTwoTables: false };
    vm.authToken = (localStorage.getItem('token') || '').trim();
    vm.tablesLoaded = false;
    if (!vm.authToken) {
      window.location.href = '/login';
    }

    // queues of the game modes; an admin can move a Panama player to another queue
    vm.queues = [];
    vm.queueOf = function (user) {
      return vm.queues.find((elem) => elem.gameModeId === user.queueGameModeId);
    };
    // time spent waiting in the queue, or as a ready player of the Panama in no queue: "<1 min", "12 min", "1h05"
    vm.waitLabel = function (user) {
      if (user.waitingSeconds == null) return '';
      const minutes = Math.floor(user.waitingSeconds / 60);
      if (minutes < 1) return '<1 min';
      if (minutes < 60) return minutes + ' min';
      return Math.floor(minutes / 60) + 'h' + String(minutes % 60).padStart(2, '0');
    };
    // Sort of the Panama table, chosen by clicking a column header (again: reversed order).
    // No column chosen: by pseudo.
    vm.panamaSort = { column: 'pseudo', reverse: false };
    const panamaSortKeys = {
      select: (user) => (vm.pseudosSelected.indexOf(user.pseudo) !== -1 ? 0 : 1),
      pseudo: () => 0,
      tarot: (user) => (user.canPlayTarot ? 0 : 1),
      twoTables: (user) => (user.canPlayTwoTables ? 0 : 1),
      // not ready, then ready; each from the shortest wait to the longest
      ready: (user) => (user.ready ? 1e9 : 0) + (user.waitingSeconds || 0),
      // by queue name, then from the shortest wait to the longest; players in no queue last
      queue: (user) => {
        const queue = vm.queueOf(user);
        return queue ? queue.name + ' ' + String(user.waitingSeconds || 0).padStart(9, '0') : '\uffff';
      },
    };
    vm.sortPanamaUsers = function (users) {
      const key = panamaSortKeys[vm.panamaSort.column] || panamaSortKeys.pseudo;
      const direction = vm.panamaSort.reverse ? -1 : 1;
      users.sort((a, b) => {
        const keyA = key(a);
        const keyB = key(b);
        return direction * (keyA < keyB ? -1 : keyA > keyB ? 1 : a.pseudo.localeCompare(b.pseudo));
      });
    };
    // only the Panama table is sorted: the other tables keep their players grouped by team
    vm.sortPanamaBy = function (table, column) {
      if (!table.panama) return;
      vm.panamaSort = { column, reverse: vm.panamaSort.column === column && !vm.panamaSort.reverse };
      vm.sortPanamaUsers(table.users);
    };
    vm.panamaSortMark = function (table, column) {
      return !table.panama || vm.panamaSort.column !== column ? '' : vm.panamaSort.reverse ? ' ▼' : ' ▲';
    };
    vm.voteOpenFor = function (user) {
      const queue = vm.queueOf(user);
      return !!queue && queue.voteOpen;
    };
    // 'start', 'wait' or null
    vm.queueVote = function (user) {
      const queue = vm.queueOf(user);
      const player = queue && queue.players.find((elem) => elem.pseudo === user.pseudo);
      return player ? player.vote : null;
    };
    // casts the vote of a queued player in their place
    vm.voteForUser = function (user, vote) {
      $http.post('/admin/users/vote', { pseudo: user.pseudo, vote })
        .then(() => vm.refreshTables(), () => vm.refreshTables());
    };
    // forces the distribution of the complete tables of a queue, without waiting for its vote
    vm.distributeQueue = function (queue) {
      const tables = queue.completeTables + ' table' + (queue.completeTables > 1 ? 's' : '');
      if (!window.confirm(`Distribuer ${tables} de ${queue.name} maintenant ?`)) {
        return;
      }
      $http.post('/admin/queues/distribute?gameModeId=' + encodeURIComponent(queue.gameModeId))
        .then(() => vm.refreshTables(), () => vm.refreshTables());
    };
    vm.emptyQueue = function (queue) {
      if (!window.confirm(`Sortir les ${queue.players.length} joueur(s) de la file ${queue.name} ?`)) {
        return;
      }
      $http.post('/admin/queues/empty?gameModeId=' + encodeURIComponent(queue.gameModeId))
        .then(() => vm.refreshTables(), () => vm.refreshTables());
    };
    // ends the session of every user but the admin who clicks
    vm.logoutEveryone = function () {
      if (!window.confirm('Déconnecter tous les utilisateurs sauf vous ? Les tables en cours seront supprimées, sans gagnant.')) {
        return;
      }
      $http.post('/admin/users/logoutAll').then(() => {
        vm.refreshTables();
        vm.loadUsers();
      });
    };
    vm.setUserQueue = function (user) {
      $http.post('/admin/users/queue', { pseudo: user.pseudo, gameModeId: user.queueGameModeId || null })
        .then(() => vm.refreshTables(), () => vm.refreshTables());
    };

    vm.refreshTables = function () {
      $http.get('/queues').then((resp) => {
        vm.queues = resp.data;
      });
      return $http.get('/tables').then((resp) => {
        const tablesData = resp.data;
        vm.tables = tablesData.map((fullTable) => {
          let users = [];
          for (var team of fullTable.teams) {
            users = [...users, ...team.users.map((user) => {
              return {
                ...user,
                team: team.name
              };
            })];
          }
          const readyCount = users.filter(u => u.ready).length;
          if (fullTable.table.panama) {
            vm.sortPanamaUsers(users);
          }
          return { name: fullTable.table.name, id: fullTable.table.id, panama: fullTable.table.panama, users: users, readyCount, teams: fullTable.teams };
        });
        vm.pseudosSelected = vm.pseudosSelected.filter((elem) => vm.tables.findIndex((table) => table.users.findIndex((user) => user.pseudo === elem) !== -1) !== -1);
        vm.tablesLoaded = true;
      });
    };

    vm.clearTables = function () {
      $http.get('/admin/tables/clear')
        .then(function () { vm.refreshTables(); })
    };

    vm.swapUsers = function () {
      $http.post('/admin/tables/swap', { pseudos: vm.pseudosSelected }).then(() => {
        vm.refreshTables();
      });
    }

    vm.createTable = function (gameModeName) {
      $http.post('/tables/manual', { gameModeName, pseudos: vm.pseudosSelected }).then(() => {
        vm.refreshTables();
      });
    }

    vm.generateTables = function () {
      $http.get('/admin/tables/preview').then(function (resp) {
        var data = resp.data;
        var preview = data.newTables;
        var remaining = data.remainingPanamaUsers;
        if (!preview || preview.length === 0) {
          window.alert('Aucune table à distribuer (pas assez de joueurs prêts ?)');
          return;
        }
        var tableSizes = preview.map(function (ft) {
          var playerCount = ft.teams.reduce(function (acc, team) { return acc + team.users.length; }, 0);
          return ft.table.name + ' : ' + playerCount + ' joueurs';
        }).join('\n');
        var message = preview.length + ' table(s) à distribuer :\n' + tableSizes + '\n\nJoueurs prêts restant en Panama : ' + remaining.length + '\n\nConfirmer la distribution ?';
        if (window.confirm(message)) {
          $http.get('/admin/tables/generate')
            .then(function () { vm.refreshTables(); });
        }
      });
    };

    vm.reshuffleTables = function () {
      $http.get('/admin/tables/shuffle')
        .then(function () { vm.refreshTables(); })
    };

    vm.notifyAll = function () {
      $http.get('/admin/notify')
    };

    vm.ready = function (pseudo, ready) {
      vm.changeUserState(pseudo, { ready });
    };
    vm.canPlayTarot = function (pseudo, canPlayTarot) {
      vm.changeUserState(pseudo, { canPlayTarot });
    };
    vm.canPlayTwoTables = function (pseudo, canPlayTwoTables) {
      vm.changeUserState(pseudo, { canPlayTwoTables });
    };
    vm.changeUserState = function (pseudo, body) {
      $http.post('/admin/users/toggleUserState?pseudo=' + pseudo, body).then(() => {
        vm.refreshTables();
      });
    }

    vm.userQuit = function (pseudo) {
      $http.get('/admin/users/quit?pseudo=' + encodeURIComponent(pseudo))
        .then(function () {
          vm.refreshTables();
        })
    };

    vm.tableFinished = function (tableId, teamName) {
      if (window.confirm(`La team ${teamName} a gagné vous etes sur?`)) {
        $http.get(`/admin/users/finish?tableId=${tableId}&winningTeam=${teamName}`).then((response) => {
          vm.refreshTables();
        });
      }
    };

    vm.changeReadyState = function (tableId, ready) {
      $http.post('/admin/tables/changeReadyState', { ready, tableId })
        .then(function () {
          vm.refreshTables();
        })
    };

    vm.tableDelete = function (tableId) {
      $http.get('/admin/tables/delete?tableId=' + tableId)
        .then(response => {
          vm.refreshTables();
        })
    };

    vm.loadUsers = function () {
      return $http.get('/admin/users/full').then((resp) => {
        vm.users = resp.data.map((user) => ({ ...user, newPassword: '' }));
        vm.applyUserSort();
      });
    };

    vm.lastConnection = function (user) {
      return user.lastConnection || null;
    };

    vm.userSort = { key: 'pseudo', desc: false };

    vm.applyUserSort = function () {
      const direction = vm.userSort.desc ? -1 : 1;
      vm.users.sort((a, b) => {
        if (vm.userSort.key === 'lastConnection') {
          const left = vm.lastConnection(a);
          const right = vm.lastConnection(b);
          // never connected users always go last
          if (left === null || right === null) {
            return (left === null) - (right === null) || a.pseudo.localeCompare(b.pseudo);
          }
          if (left !== right) return (left - right) * direction;
        }
        return a.pseudo.localeCompare(b.pseudo) * (vm.userSort.key === 'pseudo' ? direction : 1);
      });
    };

    vm.sortUsers = function (key) {
      if (vm.userSort.key === key) {
        vm.userSort.desc = !vm.userSort.desc;
      } else {
        // most recent first by default for dates
        vm.userSort = { key: key, desc: key === 'lastConnection' };
      }
      vm.applyUserSort();
    };

    vm.userSortIndicator = function (key) {
      if (vm.userSort.key !== key) return '';
      return vm.userSort.desc ? '▼' : '▲';
    };

    vm.createUser = function () {
      const payload = { ...vm.newUser };
      vm.createError = '';
      $http.post('/admin/users/create', payload).then(() => {
        // the form lives on its own page: go back to the list once the account exists
        window.location.href = '/users.html';
      }, (rejection) => {
        const reasons = {
          'missing required fields': 'Pseudo, email et mot de passe sont obligatoires.',
          'invalid email': 'Email invalide.',
          'existing user': 'Ce pseudo existe déjà.',
          'existing email': 'Cet email existe déjà.'
        };
        vm.createError = reasons[rejection.data] || 'Création impossible.';
      });
    };

    // local dev server only: the route answers 404 in production
    vm.isLocal = !!window.isLocalSite;
    vm.createRandomUser = function () {
      $http.post('/admin/users/createRandom').then(() => {
        vm.refreshTables();
        vm.loadUsers();
      });
    };

    // local dev server only: every test user waiting in a queue answers its vote
    vm.testUsersVote = function (vote) {
      $http.post('/admin/queues/testVote?vote=' + vote).then(() => {
        vm.refreshTables();
      });
    };

    vm.saveUser = function (user) {
      const payload = {
        pseudo: user.pseudo,
        email: user.email,
        admin: user.admin,
        ready: user.ready,
        canPlayTarot: user.canPlayTarot,
        canPlayTwoTables: user.canPlayTwoTables,
        newPassword: user.newPassword || undefined
      };
      $http.post('/admin/users/update?userId=' + encodeURIComponent(user.id), payload).then(() => {
        user.newPassword = '';
        vm.loadUsers();
      });
    };

    vm.deleteUserAdmin = function (user) {
      if (!window.confirm(`Supprimer ${user.pseudo} ?`)) {
        return;
      }
      $http.delete('/admin/users/delete?userId=' + encodeURIComponent(user.id)).then(() => {
        vm.loadUsers();
      });
    };

    vm.generateToken = function (user) {
      $http.post('/admin/users/generateToken?userId=' + encodeURIComponent(user.id)).then((resp) => {
        user.generatedToken = resp.data.token;
      });
    };

    vm.addUserToPanama = function (user) {
      $http.post('/admin/users/addToPanama?userId=' + encodeURIComponent(user.id)).then(() => {
        vm.refreshTables();
      });
    };

    vm.formatTimestamp = function (value) {
      if (!value) return '-';
      const date = new Date(value);
      return isNaN(date.getTime()) ? '-' : date.toLocaleString();
    };

    vm.toggleUser = function (userName, checked) {
      if (checked) {
        if (!vm.pseudosSelected.includes(userName)) {
          vm.pseudosSelected.push(userName);
        }
      } else {
        vm.pseudosSelected =
          vm.pseudosSelected.filter(u => u !== userName);
      }
    }

    // moves the selected Panama players to a queue (null: out of any queue), in the order of the list
    vm.selectedIn = function (table) {
      return table.users.filter((user) => vm.pseudosSelected.includes(user.pseudo));
    };
    vm.moveSelectedToQueue = function (table, queue) {
      const gameModeId = queue ? queue.gameModeId : null;
      const players = vm.selectedIn(table).filter((user) => (user.queueGameModeId || null) !== gameModeId);
      // one after the other, so the arrival order in the queue is the one of the list
      players
        .reduce((previous, user) => previous.then(() => $http.post('/admin/users/queue', { pseudo: user.pseudo, gameModeId })), Promise.resolve())
        .then(() => vm.refreshTables(), () => vm.refreshTables());
    };

    // header checkbox of a table: selects or unselects all its players at once
    vm.allSelected = function (table) {
      return table.users.length > 0 && table.users.every((user) => vm.pseudosSelected.includes(user.pseudo));
    };
    vm.toggleAllUsers = function (table, checked) {
      table.users.forEach((user) => vm.toggleUser(user.pseudo, checked));
    };

    $http.get('/me').then((response) => {
      vm.user = response.data;
      // periodic refresh, in case a websocket notification is missed
      setInterval(vm.refreshTables, 5000);
      vm.refreshTables().then(() => {
        vm.connectWebsocket();
      });
      vm.loadUsers();
    });

    vm.connectWebsocket = function () {
      const scheme = document.location.protocol === 'http:' ? 'ws://' : 'wss://';

      function connect() {
        const ws = new WebSocket(scheme + location.host + '/socket?auth_token=' + encodeURIComponent(vm.authToken));
        vm.websocket = ws;

        ws.onopen = function () {
          vm.messages = 'Connected to Meltdown, tables updated';
          $scope.$applyAsync();
          // vm.refreshTables();
        };

        ws.onmessage = function (event) {
          vm.refreshTables();
        };

        ws.onerror = function () { try { ws.close(); } catch (e) { } };

        ws.onclose = function () {
          $scope.$applyAsync();
          $timeout(connect, 1000);
        };
      }

      connect();
    };
  }
  ]);