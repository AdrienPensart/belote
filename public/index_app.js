angular.module('meltdownApp', [])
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
        console.error('Error response intercepted:', rejection);
        if (rejection.status === 401) {
          localStorage.removeItem('token');
          window.location.href = '/login';
        }

        return $q.reject(rejection); // Always return a rejected promise
      }
    };
  })
  .config(function ($httpProvider) {
    $httpProvider.interceptors.push('myHttpInterceptor');
  })
  .controller('MainController', ['$http', '$timeout', '$scope', function ($http, $timeout, $scope) {
    const vm = this;
    vm.username = (localStorage.getItem('username') || '').trim();
    vm.authToken = (localStorage.getItem('token') || '').trim();
    if (!vm.authToken) {
      window.location.href = '/login';
    }
    if (vm.username) {
      vm.usernameInput = vm.username;
    }
    vm.pseudosSelected = [];
    vm.tables = [];
    vm.tablesLoaded = false;
    vm.queues = [];
    vm.myQueue = null;
    vm.myVote = null;

    // One queue per game mode; a queue votes once it can fill enough complete tables.
    vm.setQueues = function (queues) {
      vm.queues = queues;
      vm.myQueue = queues.find((queue) => queue.players.some((player) => player.pseudo === vm.user.pseudo)) || null;
      const me = vm.myQueue && vm.myQueue.players.find((player) => player.pseudo === vm.user.pseudo);
      vm.myVote = me ? me.vote : null;
    };
    vm.refreshQueues = function () {
      return $http.get('/queues').then((resp) => vm.setQueues(resp.data));
    };
    vm.joinQueue = function (gameModeId) {
      $http.post('/queue/join', { gameModeId }).then((resp) => {
        vm.setQueues(resp.data);
        vm.refreshTables();
      });
    };
    vm.voteQueue = function (vote) {
      $http.post('/queue/vote', { vote }).then((resp) => {
        vm.setQueues(resp.data);
        vm.refreshTables();
      }, () => vm.refreshTables());
    };
    // time spent waiting, by a player of a queue or of the Panama: "<1 min", "12 min", "1h05"
    vm.waitLabel = function (player) {
      if (player.waitingSeconds == null) return '';
      const minutes = Math.floor(player.waitingSeconds / 60);
      if (minutes < 1) return '<1 min';
      if (minutes < 60) return minutes + ' min';
      return Math.floor(minutes / 60) + 'h' + String(minutes % 60).padStart(2, '0');
    };
    // Sort of the Panama table, chosen by clicking a column header (again: reversed order).
    // No column chosen: the player first, then the others by pseudo.
    vm.panamaSort = { column: null, reverse: false };
    const panamaSortKeys = {
      select: (user) => (vm.pseudosSelected.indexOf(user.pseudo) !== -1 ? 0 : 1),
      pseudo: () => 0,
      tarot: (user) => (user.canPlayTarot ? 0 : 1),
      twoTables: (user) => (user.canPlayTwoTables ? 0 : 1),
      // not ready, then ready; each from the shortest wait to the longest
      ready: (user) => (user.ready ? 1e9 : 0) + (user.waitingSeconds || 0),
      // by queue name, then from the shortest wait to the longest; players in no queue last
      queue: (user) => (user.queueGameModeId ? vm.queueName(user.queueGameModeId) + ' ' + String(user.waitingSeconds || 0).padStart(9, '0') : '\uffff'),
    };
    vm.sortPanamaUsers = function (users) {
      const key = panamaSortKeys[vm.panamaSort.column];
      const direction = vm.panamaSort.reverse ? -1 : 1;
      users.sort((a, b) => {
        if (!key) {
          if (a.pseudo === vm.user.pseudo) return -1;
          if (b.pseudo === vm.user.pseudo) return 1;
          return a.pseudo.localeCompare(b.pseudo);
        }
        const keyA = key(a);
        const keyB = key(b);
        const order = keyA < keyB ? -1 : keyA > keyB ? 1 : a.pseudo.localeCompare(b.pseudo);
        return direction * order;
      });
    };
    vm.sortPanamaBy = function (table, column) {
      vm.panamaSort = { column, reverse: vm.panamaSort.column === column && !vm.panamaSort.reverse };
      vm.sortPanamaUsers(table.users);
    };
    vm.panamaSortMark = function (column) {
      return vm.panamaSort.column !== column ? '' : vm.panamaSort.reverse ? ' ▼' : ' ▲';
    };
    // why the vote buttons are greyed out
    vm.voteClosedHint = function (queue) {
      return 'Le vote ouvre à ' + (queue.minTables * queue.tableSize) + ' joueurs dans la file (' + queue.players.length + ' actuellement)';
    };
    vm.queueName = function (gameModeId) {
      const queue = vm.queues.find((elem) => elem.gameModeId === gameModeId);
      return queue ? queue.name : '-';
    };

    vm.quit = function () {
      $http.get('/user/quit').then(() => {
        vm.websocket.close();
        setTimeout(() => {
          localStorage.removeItem('username');
          localStorage.removeItem('token');
          window.location.href = '/';
        }, 500);
      });
    };

    vm.finish = function (tableId, teamName) {
      if (window.confirm(`La team ${teamName} a gagné vous etes sur?`)) {
        $http.get(`/user/finish?tableId=${tableId}&winningTeam=${teamName}`).then((response) => {
          vm.refreshTables();
        });
      }
    };

    vm.swapPartner = function (table) {
      if (!window.confirm('Échanger de partenaire sur cette table ? Tout le monde doit être d\'accord.')) {
        return;
      }
      $http.post('/table/swapPartner?tableId=' + encodeURIComponent(table.id)).then(() => {
        vm.refreshTables();
      }, (rejection) => {
        const started = rejection.data && /started/.test(rejection.data.message || '');
        window.alert(started ? 'La partie a commencé : les partenaires ne peuvent plus être échangés.' : 'Échange impossible sur cette table.');
        vm.refreshTables();
      });
    };

    vm.ready = function (ready) {
      this.changeUserState({ ready });
    };
    vm.canPlayTarot = function (canPlayTarot) {
      this.changeUserState({ canPlayTarot });
    };
    vm.canPlayTwoTables = function (canPlayTwoTables) {
      this.changeUserState({ canPlayTwoTables });
    };
    vm.changeUserState = function (body) {
      $http.post('/user/changeUserState', body).then(() => {
        vm.refreshTables();
      });
    }

    // the tables the player is seated at are shown first, the others (and the Panama) after
    vm.isMyTable = function (table) {
      return !table.panama && table.inThatTable;
    };
    vm.isOtherTable = function (table) {
      return !vm.isMyTable(table);
    };

    vm.refreshTables = function () {
      vm.refreshQueues();
      return $http.get('/tables').then((resp) => {
        const tablesData = resp.data;
        let newOnTable = false;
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
          let onThatTable = users.find((elem) => elem.pseudo === vm.user.pseudo) !== undefined;
          if (!fullTable.table.panama && onThatTable) {
            newOnTable = true;
          }
          const readyCount = users.filter(u => u.ready).length;
          if (fullTable.table.panama) {
            vm.sortPanamaUsers(users);
          }
          // partners can be exchanged on a table played in teams of two, until a score is recorded
          const myTeam = fullTable.teams.find((team) => team.users.some((elem) => elem.pseudo === vm.user.pseudo));
          const canSwapPartner = !fullTable.table.panama && !!myTeam && myTeam.users.length === 2 && !fullTable.scoreTeam1 && !fullTable.scoreTeam2;
          return { name: fullTable.table.name, id: fullTable.table.id, panama: fullTable.table.panama, users: users, readyCount, inThatTable: onThatTable, canSwapPartner, teams: fullTable.teams, scoreTeam1: fullTable.scoreTeam1 || 0, scoreTeam2: fullTable.scoreTeam2 || 0, pointsLimit: fullTable.table.pointsLimit };
        });
        vm.tables.sort((a, b) => (b.panama ? 1 : 0) - (a.panama ? 1 : 0) || (b.inThatTable ? 1 : 0) - (a.inThatTable ? 1 : 0));
        vm.onTable = newOnTable;
        vm.tablesLoaded = true;
        var panamaTable = vm.tables.find(function (t) { return t.panama; });
        if (panamaTable) {
          var me = panamaTable.users.find(function (u) { return u.pseudo === vm.user.pseudo; });
          if (me) {
            vm.user.ready = me.ready;
            vm.user.canPlayTarot = me.canPlayTarot;
            vm.user.canPlayTwoTables = me.canPlayTwoTables;
          }
        }
        vm.pseudosSelected = vm.pseudosSelected.filter((elem) => vm.tables[0].users.findIndex((user) => user.pseudo === elem) !== -1);
      });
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

    vm.createTable = function (gameModeName) {
      $http.post('/tables/manual', { gameModeName, pseudos: vm.pseudosSelected }).then(() => {
        vm.refreshTables();
      });
    }

    vm.connectWebsocket = function () {
      const scheme = location.protocol === 'http:' ? 'ws://' : 'wss://';
      const ws = new WebSocket(scheme + location.host + '/socket?auth_token=' + encodeURIComponent(vm.authToken));
      vm.websocket = ws;

      ws.onmessage = (event) => {
        vm.refreshTables();
      };

      ws.onerror = () => ws.close();

      ws.onclose = () => {
        $timeout(vm.connectWebsocket, 1000);
      };
    };

    $http.get('/me').then((response) => {
      vm.user = response.data;
      // the welcome disclaimer must be accepted once before playing
      if (!vm.user.disclaimerAcceptedAt) {
        window.location.href = '/disclaimer';
        return;
      }
      // periodic refresh, in case a websocket notification is missed
      setInterval(vm.refreshTables, 5000);
      vm.refreshTables().then(() => {
        vm.connectWebsocket();
      });
    });
  }
  ]);