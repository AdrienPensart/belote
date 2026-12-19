// The belote table played online: one page per player, each on their own phone.
//
// The server holds the game and the rules (src/services/CardGameService.ts). This page only shows
// what it is sent, a "view" of the table for this player, and sends back what the player answers:
// a bid, a card, or the next deal. Views arrive on a websocket, one per thing that happened, and
// are shown one after the other so that the cards fall one by one.
(function () {
	'use strict';

	var SUITS = {
		heart: { symbol: '♥', name: 'Cœur', red: true },
		spade: { symbol: '♠', name: 'Pique', red: false },
		diamond: { symbol: '♦', name: 'Carreau', red: true },
		club: { symbol: '♣', name: 'Trèfle', red: false },
	};
	// colors alternate in the hand
	var SUIT_ORDER = ['spade', 'heart', 'club', 'diamond'];
	var VALUE_NAMES = { '01': 'As', '07': '7', '08': '8', '09': '9', 10: '10', 11: 'Valet', 13: 'Dame', 14: 'Roi' };
	// strongest first
	var PLAIN_ORDER = ['01', '10', '14', '13', '11', '09', '08', '07'];
	var TRUMP_ORDER = ['11', '09', '01', '10', '14', '13', '08', '07'];
	var RESULTS = {
		made: 'Contrat rempli',
		down: 'Chuté : dedans',
		litige: 'Litige',
		capot: 'Capot !',
		capotDefense: 'Capot de la défense !',
	};
	var ERRORS = {
		'not your turn': "Ce n'est pas à toi de jouer",
		'the game is over': 'La partie est terminée',
		'the game has already started': 'La partie a déjà commencé',
		'this player is at the table': 'Ce joueur est à la table',
		'not on this table': "Tu n'es pas à cette table",
	};
	// how long each thing that happens stays on screen before the next one, in milliseconds
	var HOLD_CARD = 550;
	var HOLD_BID = 700;
	var HOLD_TRICK = 1500;
	var COLLECT = 650;
	// dealing: time between two packets of cards, between two cards of a packet, and of one flight
	var DEAL_PACKET = 170;
	var DEAL_CARD = 45;
	var DEAL_FLIGHT = 320;
	// flight of a card from its player to the middle of the table
	var PLAY_FLIGHT = 420;

	var token = (localStorage.getItem('token') || '').trim();
	var tableId = parseInt(new URLSearchParams(location.search).get('tableId') || '', 10);
	var top = document.getElementById('top');
	var felt = document.getElementById('felt');
	var mine = document.getElementById('mine');
	var overlayRoot = document.getElementById('overlay');

	// The dealer's token, as on a card table: a white disc with a notched rim, put next to the
	// name of the player who dealt the cards.
	var DEALER_TOKEN =
		'<span class="pl-dealer" role="img" aria-label="Donneur" title="Donneur : a distribué les cartes">' +
		'<svg viewBox="0 0 32 32" aria-hidden="true">' +
		'<circle cx="16" cy="16" r="15" fill="#fbf7ea" stroke="#1b1b1b" stroke-width="1.5"/>' +
		'<circle cx="16" cy="16" r="12.6" fill="none" stroke="#b3202f" stroke-width="2.6" stroke-dasharray="4.4 5.5"/>' +
		'<circle cx="16" cy="16" r="9.6" fill="#fbf7ea" stroke="#c9a227" stroke-width="1"/>' +
		'<text x="16" y="20.6" text-anchor="middle" font-family="Georgia, serif" font-size="13" font-weight="700" fill="#1b1b1b">D</text>' +
		'</svg></span>';
	var toasts = document.getElementById('toasts');

	// the view on screen, and those waiting to be
	var shown = null;
	var queue = [];
	var playing = false;
	// the complete trick held on the table before it is collected
	var heldTrick = null;
	var collecting = false;
	// the cards being dealt: { start, round (1: three then two cards each, 2: the rest after
	// someone took), first (seat served first), step (1 or 3: next seat served), fresh (cards
	// that just came into the hand of the viewer), duration }
	var dealing = null;
	// when each card of the trick on the table was played, by card
	var playedAt = {};
	var dealSeats = { first: 0, step: 1 };
	var sending = false;
	var overlay = null; // 'summary' | 'sheet' | 'lastTrick' | 'menu' | null
	var summarySeenRev = -1;
	var gone = false;

	if (!token) {
		location.href = '/login';
		return;
	}

	// ----- small helpers -----

	function esc(text) {
		return String(text).replace(/[&<>"']/g, function (char) {
			return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char];
		});
	}
	function suitOf(card) {
		return card.split('_')[0];
	}
	function valueOf(card) {
		return card.split('_')[1];
	}
	function cardLabel(card) {
		return VALUE_NAMES[valueOf(card)] + ' de ' + SUITS[suitOf(card)].name.toLowerCase();
	}
	function suitHtml(suit) {
		return '<span class="suit ' + (SUITS[suit].red ? 'red' : 'dark') + '">' + SUITS[suit].symbol + '</span>';
	}
	function cardHtml(card, extraClass, tag) {
		tag = tag || 'div';
		return (
			'<' + tag + ' class="card ' + (extraClass || '') + '" data-card="' + card + '"' + (tag === 'button' ? ' type="button"' : '') +
			' aria-label="' + cardLabel(card) + '"><img src="/cards/' + card + '.png" alt="' + cardLabel(card) + '" draggable="false" /></' + tag + '>'
		);
	}
	function wait(ms) {
		return new Promise(function (resolve) {
			setTimeout(resolve, ms);
		});
	}
	// Whether `view` comes right after cards were dealt, and which round of the deal it was.
	function dealRound(previous, view) {
		var game = view.game;
		if (!previous || !game) return 0;
		var total = function (counts) {
			return counts.reduce(function (sum, count) { return sum + count; }, 0);
		};
		var cards = total(game.handCounts);
		var before = previous.game;
		if (cards === 20 && game.cardReturned && game.bids.length === 0) {
			return !before || before.dealNumber !== game.dealNumber || before.passedDeals !== game.passedDeals || total(before.handCounts) !== 20 ? 1 : 0;
		}
		if (cards === 32 && before && before.dealNumber === game.dealNumber && total(before.handCounts) === 20) return 2;
		return 0;
	}

	// Starts the animation of a deal: the cards leave the deck in the middle of the table, by
	// packets, one player after the other from the one next to the dealer. Returns how long it lasts.
	function startDealing(previous, view, round) {
		var game = view.game;
		if (round === 1) {
			// the first to speak is the player served first, next to the dealer
			dealSeats = { first: game.request.position, step: (game.request.position - game.dealer + 4) % 4 === 3 ? 3 : 1 };
		}
		var before = previous.game && round === 2 ? previous.game.hand : [];
		var passes = round === 1 ? 2 : 1;
		dealing = {
			start: Date.now(),
			round: round,
			first: dealSeats.first,
			step: dealSeats.step,
			fresh: game.hand.filter(function (card) { return before.indexOf(card) === -1; }),
			duration: passes * 4 * DEAL_PACKET + 2 * DEAL_CARD + DEAL_FLIGHT + 150,
		};
		return dealing.duration;
	}

	// When the `index`-th card dealt to `seat` in this round leaves the deck, as the style of its
	// animation. A page redrawn while the cards fly goes on where the animation was.
	function dealStyle(seat, index) {
		var turn = ((seat - dealing.first) * dealing.step + 16) % 4;
		var second = dealing.round === 1 && index >= 3;
		var delay = ((second ? 4 : 0) + turn) * DEAL_PACKET + (second ? index - 3 : index) * DEAL_CARD;
		return 'animation-delay:' + (delay - (Date.now() - dealing.start)) + 'ms';
	}

	function toast(text, kind) {
		var element = document.createElement('div');
		element.className = 'pl-toast ' + (kind || '');
		element.textContent = text;
		toasts.appendChild(element);
		setTimeout(function () {
			element.classList.add('leaving');
		}, 2600);
		setTimeout(function () {
			element.remove();
		}, 3000);
	}

	function sortHand(hand, trump) {
		var suits = SUIT_ORDER.filter(function (suit) {
			return hand.some(function (card) {
				return suitOf(card) === suit;
			});
		});
		// with three suits, two of the same color would touch: put the lonely color between them
		if (suits.length === 3) {
			var reds = suits.filter(function (suit) {
				return SUITS[suit].red;
			});
			var lonely = reds.length === 1 ? reds[0] : suits.find(function (suit) { return !SUITS[suit].red; });
			var others = suits.filter(function (suit) { return suit !== lonely; });
			suits = [others[0], lonely, others[1]];
		}
		return hand.slice().sort(function (a, b) {
			var bySuit = suits.indexOf(suitOf(a)) - suits.indexOf(suitOf(b));
			if (bySuit !== 0) return bySuit;
			var order = suitOf(a) === trump ? TRUMP_ORDER : PLAIN_ORDER;
			return order.indexOf(valueOf(a)) - order.indexOf(valueOf(b));
		});
	}

	// Where a seat is drawn: the player at the bottom, their partner in front of them, and the
	// others on the side the play comes from.
	function placeOf(view, seat) {
		var origin = view.me === null ? 0 : view.me;
		var offset = (seat - origin + 4) % 4;
		var counterClockwise = view.game && view.game.counterClockwise;
		return ['bottom', counterClockwise ? 'right' : 'left', 'top', counterClockwise ? 'left' : 'right'][offset];
	}
	function teamLabel(view, team) {
		if (view.me === null) return 'Équipe ' + view.teamNames[team];
		return view.me % 2 === team ? 'Nous' : 'Eux';
	}
	function teamDot(view, team) {
		return '<span class="team-dot team-' + esc(view.teamNames[team]) + '"></span>';
	}

	// ----- talking to the server -----

	function api(path, body) {
		return fetch(path + (path.indexOf('?') === -1 ? '?' : '&') + 'tableId=' + tableId, {
			method: body === undefined ? 'GET' : 'POST',
			headers: { Authorization: token, 'Content-Type': 'application/json' },
			body: body === undefined ? undefined : JSON.stringify(body),
		}).then(function (response) {
			if (response.status === 401) {
				localStorage.removeItem('token');
				location.href = '/login';
				throw new Error('login');
			}
			return response.json().then(
				function (data) {
					return { status: response.status, data: data };
				},
				function () {
					return { status: response.status, data: {} };
				},
			);
		});
	}

	function refresh() {
		return api('/table/game').then(function (result) {
			if (result.status === 200) {
				receive(result.data);
			} else {
				leave(result.status);
			}
		});
	}

	// The table is over, was deleted, or was never ours.
	function leave(status) {
		if (gone) return;
		gone = true;
		queue = [];
		top.innerHTML = '<a class="pl-back" href="/">‹ Accueil</a>';
		mine.innerHTML = '';
		felt.innerHTML =
			'<div class="pl-panel"><h2>' +
			(shown ? 'La table est terminée' : status === 403 || status === 404 ? "Tu n'es pas à cette table" : 'Table introuvable') +
			'</h2><p>' +
			(shown ? 'La partie est finie ou la table a été fermée.' : 'Rejoins une table de belote depuis l’accueil pour jouer en ligne.') +
			'</p><a class="pl-button primary" href="/">Retour à l’accueil</a></div>';
		overlayRoot.innerHTML = '';
	}

	function send(path, body) {
		if (sending) return Promise.resolve();
		sending = true;
		return api(path, body)
			.then(function (result) {
				if (result.status !== 200) {
					var message = result.data.message || 'Erreur';
					toast(ERRORS[message] || message, 'error');
					return refresh();
				}
				(result.data.views || []).forEach(receive);
			})
			.catch(function () {
				toast('Connexion perdue, nouvel essai…', 'error');
			})
			.then(function () {
				sending = false;
				render();
			});
	}

	var socket = null;
	var refreshTimer = null;
	function connect() {
		if (gone) return;
		var scheme = location.protocol === 'http:' ? 'ws://' : 'wss://';
		socket = new WebSocket(scheme + location.host + '/socket?tableId=' + tableId + '&auth_token=' + encodeURIComponent(token));
		socket.onmessage = function (event) {
			var text = String(event.data);
			if (text.charAt(0) === '{') {
				var message = JSON.parse(text);
				if (message.type === 'game' && message.view.tableId === tableId) receive(message.view);
				return;
			}
			// something changed elsewhere: the table may have been finished, or its points limit changed
			clearTimeout(refreshTimer);
			refreshTimer = setTimeout(refresh, 400);
		};
		socket.onerror = function () {
			socket.close();
		};
		socket.onclose = function () {
			setTimeout(function () {
				// what happened in the meantime was missed
				refresh().catch(function () {});
				connect();
			}, 1500);
		};
	}

	// ----- showing views one after the other -----

	function revOf(view) {
		return view.game ? view.game.rev : -1;
	}

	function receive(view) {
		if (gone) return;
		var last = queue.length ? queue[queue.length - 1] : shown;
		if (last && revOf(view) < revOf(last)) return;
		if (last && revOf(view) === revOf(last)) {
			// nothing was played: someone arrived or left, a bot took a seat, the limit changed
			if (queue.length) {
				queue[queue.length - 1] = view;
			} else {
				shown = view;
				render();
			}
			return;
		}
		queue.push(view);
		if (!playing) playQueue();
	}

	function playQueue() {
		playing = true;
		var step = function () {
			if (!queue.length || gone) {
				playing = false;
				render();
				return;
			}
			var previous = shown;
			var view = queue.shift();
			// a long list (bots playing a whole deal, a page that comes back) goes faster
			var speed = queue.length > 8 ? 0.3 : queue.length > 3 ? 0.6 : 1;
			var game = view.game;
			var first = !previous || !previous.game || !game;
			var hold = Promise.resolve();
			shown = view;
			announce(previous, view);
			var round = speed === 1 ? dealRound(previous, view) : 0;
			if (round) {
				hold = wait(startDealing(previous, view, round)).then(function () {
					dealing = null;
				});
				render();
				hold.then(step);
				return;
			}
			if (!first && (game.lastEvent === 'trickWon' || game.lastEvent === 'dealEnded') && game.lastTrick) {
				// the fourth card falls, the trick stays a moment, then goes to who won it
				heldTrick = game.lastTrick;
				render();
				hold = wait(HOLD_TRICK * speed)
					.then(function () {
						collecting = true;
						render();
						return wait(COLLECT);
					})
					.then(function () {
						heldTrick = null;
						collecting = false;
					});
			} else {
				render();
				// every card and every bid stays long enough to be seen, even when the next one is
				// already there: the moves of the bots arrive together, one message each
				if (!first) {
					hold = wait((game.trick ? HOLD_CARD : HOLD_BID) * speed);
				}
			}
			hold.then(step);
		};
		step();
	}

	// What is worth saying aloud between two views.
	function announce(previous, view) {
		if (!previous || !previous.game || !view.game) return;
		var before = previous.game;
		var game = view.game;
		if (game.announces.length > before.announces.length && game.dealNumber === before.dealNumber) {
			var said = game.announces[game.announces.length - 1];
			toast(view.players[said.position].pseudo + ' : ' + (said.word === 'belote' ? 'Belote !' : 'Rebelote !'), 'gold');
		}
		if (game.lastEvent === 'dealt' && game.passedDeals > 0 && game.rev !== before.rev) {
			toast("Personne n'a pris : nouvelle donne");
		}
		if (game.taker !== null && before.taker === null && game.dealNumber === before.dealNumber) {
			toast(view.players[game.taker].pseudo + ' prend à ' + SUITS[game.trump].name.toLowerCase(), 'gold');
		}
	}

	function settled() {
		return !playing && queue.length === 0 && !heldTrick;
	}

	// ----- drawing -----

	function render() {
		if (gone || !shown) return;
		var view = shown;
		var game = view.game;
		renderTop(view);
		if (!game) {
			renderLobby(view);
			mine.innerHTML = '';
			overlayRoot.innerHTML = '';
			return;
		}
		if (overlay === 'summary' && game.lastEvent !== 'dealEnded') {
			// someone dealt the next one
			overlay = null;
		}
		if (settled() && game.lastEvent === 'dealEnded' && summarySeenRev !== game.rev) {
			summarySeenRev = game.rev;
			overlay = 'summary';
		}
		renderFelt(view);
		renderMine(view);
		renderOverlay(view);
	}

	function renderTop(view) {
		var game = view.game;
		var html = '<a class="pl-back" href="/" title="Retour à l’accueil">‹</a>';
		if (game) {
			var first = view.me === null ? 0 : view.me % 2;
			html +=
				'<div class="pl-score" title="' + esc(view.tableName) + '">' +
				[first, 1 - first]
					.map(function (team) {
						return (
							'<span class="pl-score-team">' + teamDot(view, team) + '<span class="label">' + teamLabel(view, team) +
							'</span><strong>' + game.points[team] + '</strong></span>'
						);
					})
					.join('<span class="dash">–</span>') +
				'<span class="limit">/ ' + view.pointsLimit + '</span>' +
				(game.litige ? '<span class="pl-litige" title="Points en litige, pour le vainqueur de la prochaine donne">⚖ ' + game.litige + '</span>' : '') +
				'</div>';
			html += '<div class="pl-contract">';
			if (game.trump && game.taker !== null) {
				html += '<span class="pl-trump" title="Atout">' + suitHtml(game.trump) + '</span><span class="who">' + esc(view.players[game.taker].pseudo) + '</span>';
			} else {
				html += '<span class="who">Donne ' + (game.dealNumber + 1) + '</span>';
			}
			html += '</div><button type="button" class="pl-icon" data-action="menu" aria-label="Menu">☰</button>';
		} else {
			html += '<div class="pl-score"><strong>' + esc(view.tableName) + '</strong></div>';
		}
		top.innerHTML = html;
	}

	function seatHtml(view, seat, compact) {
		var game = view.game;
		var player = view.players[seat];
		var place = placeOf(view, seat);
		var isTurn = game && settled() && !game.over && game.request.kind !== 'deal' && game.request.position === seat;
		var classes = ['pl-seat', place, 'team-' + esc(player.team)];
		if (isTurn) classes.push('turn');
		if (!player.connected && !player.bot) classes.push('away');
		// the trick held on the table is going to this player
		var winsTrick = !!heldTrick && heldTrick.master === seat;
		if (winsTrick) classes.push('wins');
		var html = '<div class="' + classes.join(' ') + '" data-seat="' + seat + '">';
		html += '<div class="pl-badge">';
		html += '<span class="team-dot team-' + esc(player.team) + '"></span>';
		html += '<span class="name">' + esc(player.pseudo) + '</span>';
		if (game && game.dealer === seat) html += DEALER_TOKEN;
		if (game && game.taker === seat) html += '<span class="chip taker" title="Preneur">' + SUITS[game.trump].symbol + '</span>';
		if (player.bot) html += '<span class="chip bot" title="Le bot joue pour ce joueur">🤖</span>';
		html += '</div>';
		if (game && !compact) {
			var count = game.handCounts[seat];
			html += '<div class="pl-backs" aria-label="' + count + ' cartes">';
			// cards being dealt fly in from the deck: the whole hand, or what was added to it
			var dealt = dealing ? (dealing.round === 1 ? count : count - 5) : 0;
			for (var i = 0; i < count; i++) {
				var order = i - (count - dealt);
				html += order >= 0 ? '<span class="back dealt" style="' + dealStyle(seat, order) + '"></span>' : '<span class="back"></span>';
			}
			html += '</div>';
		}
		if (!player.connected && !player.bot && seat !== view.me) {
			html += game
				? '<button type="button" class="pl-mini" data-action="bot-on" data-seat="' + seat + '" title="Ce joueur n’a pas la page ouverte : le bot peut jouer à sa place">Absent · 🤖 bot</button>'
				: '<span class="pl-mini quiet">pas encore là</span>';
		} else if (game && view.admin && seat !== view.me && !game.over) {
			// an admin decides for any seat, even when its player is there
			html += player.bot
				? '<button type="button" class="pl-mini" data-action="bot-off" data-seat="' + seat + '" title="Admin : rendre la main à ce joueur">Rendre la main</button>'
				: '<button type="button" class="pl-mini" data-action="bot-on" data-seat="' + seat + '" title="Admin : le bot joue à la place de ce joueur">🤖 bot</button>';
		}
		if (winsTrick) html += '<span class="pl-won-tag">' + (seat === view.me ? 'Tu remportes le pli' : 'Remporte le pli') + '</span>';
		html += bubbleHtml(view, seat);
		html += '</div>';
		return html;
	}

	// What a player just said in the bidding.
	function bubbleHtml(view, seat) {
		var game = view.game;
		if (!game || game.trick || game.lastEvent === 'dealEnded') return '';
		var bids = game.bids.filter(function (bid) {
			return bid.position === seat;
		});
		if (!bids.length) return '';
		var bid = bids[bids.length - 1];
		var text = bid.bid === 'pass' ? 'Passe' : bid.bid === 'take' ? 'Je prends !' : suitHtml(bid.bid) + ' ' + SUITS[bid.bid].name;
		return '<div class="pl-bubble ' + (bid.bid === 'pass' ? 'pass' : 'take') + '">' + text + '</div>';
	}

	function renderFelt(view) {
		var game = view.game;
		var html = '';
		if (game.trump) html += '<div class="pl-watermark ' + (SUITS[game.trump].red ? 'red' : 'dark') + '">' + SUITS[game.trump].symbol + '</div>';
		for (var seat = 0; seat < 4; seat++) {
			if (placeOf(view, seat) !== 'bottom' || view.me === null) html += seatHtml(view, seat, false);
		}

		var trick = heldTrick || game.trick;
		html += '<div class="pl-center">';
		if (trick && trick.plays.length) {
			var winner = heldTrick ? placeOf(view, heldTrick.master) : null;
			// a complete trick: its best card stands out and arrows point at who takes it, then
			// the four cards gather and slide to that player
			if (heldTrick && !collecting) html += '<div class="pl-win-arrow to-' + winner + '" aria-hidden="true"><i></i><i></i><i></i></div>';
			html += '<div class="pl-trick' + (heldTrick ? ' won' : '') + (collecting ? ' collect to-' + winner : '') + '">';
			// a card that was not on the table at the last drawing has just been played: it flies
			// from its player. The time it left is kept, so that the flight goes on when the page
			// is drawn again meanwhile (it is, as soon as the move is settled).
			var previous = renderFelt.lastPlays;
			var now = Date.now();
			trick.plays.forEach(function (play, index) {
				var place = placeOf(view, play.position);
				if (previous && previous.indexOf(play.card) === -1) playedAt[play.card] = now;
				var flown = play.card in playedAt ? now - playedAt[play.card] : PLAY_FLIGHT;
				var isNew = flown < PLAY_FLIGHT;
				var isMaster = trick.master === play.position && trick.plays.length > 1;
				html += '<div class="pl-slot ' + place + (isNew ? ' drop' : '') + (isMaster ? ' master' : '') + '" style="z-index:' + (index + 1) + (isNew ? ';animation-delay:-' + flown + 'ms' : '') + '">' + cardHtml(play.card) + '</div>';
			});
			html += '</div>';
			renderFelt.lastPlays = trick.plays.map(function (play) { return play.card; });
		} else {
			renderFelt.lastPlays = [];
			playedAt = {};
			if (game.cardReturned) {
				html +=
					'<div class="pl-auction"><div class="pl-deck"><span class="back"></span><span class="back"></span><span class="back"></span></div>' +
					'<div class="pl-returned' + (dealing ? ' dealt' : '') + '"' +
					// turned over once everybody has their five cards
					(dealing ? ' style="animation-delay:' + (dealing.duration - 450 - (Date.now() - dealing.start)) + 'ms"' : '') +
					'>' + cardHtml(game.cardReturned) + '<span class="caption">Retourne</span></div></div>';
			} else if (game.request.kind === 'deal' && settled()) {
				html += '<div class="pl-waiting">' + (game.over ? 'Partie terminée' : 'Donne terminée') + '</div>';
			}
		}
		html += '</div>';

		if (game.taker !== null && (game.tricksWon[0] || game.tricksWon[1])) {
			var first = view.me === null ? 0 : view.me % 2;
			html +=
				'<div class="pl-tricks-won">Plis · ' + teamLabel(view, first) + ' <strong>' + game.tricksWon[first] + '</strong> · ' +
				teamLabel(view, 1 - first) + ' <strong>' + game.tricksWon[1 - first] + '</strong></div>';
		}
		felt.innerHTML = html;
	}

	function renderMine(view) {
		var game = view.game;
		if (view.me === null) {
			mine.innerHTML = '<div class="pl-status">Tu regardes cette table sans y jouer.</div>';
			return;
		}
		var me = view.me;
		var ready = settled() && !sending && !game.over;
		var myTurn = ready && game.request.kind !== 'deal' && game.request.position === me;
		var bot = view.players[me].bot;
		var html = seatHtml(view, me, true);

		html += '<div class="pl-actions">';
		if (game.over) {
			html += '<button type="button" class="pl-button primary" data-action="summary">Résultat de la partie</button>';
		} else if (bot) {
			html += '<span class="pl-status">🤖 Le bot joue pour toi</span><button type="button" class="pl-button primary" data-action="bot-off">Reprendre la main</button>';
		} else if (myTurn && game.request.kind === 'take') {
			var suit = suitOf(game.cardReturned);
			html +=
				'<button type="button" class="pl-button primary" data-answer="take">Prendre à ' + suitHtml(suit) + '</button>' +
				'<button type="button" class="pl-button" data-answer="pass">Passer</button>';
		} else if (myTurn && game.request.kind === 'trump') {
			html += game.request.choices
				.map(function (color) {
					return '<button type="button" class="pl-button primary suit-choice" data-answer="' + color + '" aria-label="' + SUITS[color].name + '">' + suitHtml(color) + '</button>';
				})
				.join('');
			html += '<button type="button" class="pl-button" data-answer="pass">Passer</button>';
		} else if (myTurn) {
			html += '<span class="pl-status turn">À toi de jouer</span>';
		} else if (ready && game.request.kind === 'deal') {
			html += '<button type="button" class="pl-button primary" data-answer="deal">Donne suivante</button><button type="button" class="pl-button" data-action="summary">Résultat</button>';
		} else if (settled() && game.request.kind !== 'deal') {
			var asked = view.players[game.request.position];
			html += '<span class="pl-status">' + esc(asked.pseudo) + (game.request.kind === 'play' ? ' joue…' : ' réfléchit…') + '</span>';
		} else {
			html += '<span class="pl-status">&nbsp;</span>';
		}
		html += '</div>';

		var choosing = myTurn && game.request.kind === 'play' && !bot;
		var hand = sortHand(game.hand, game.trump);
		html += '<div class="pl-hand' + (choosing ? ' choosing' : '') + '" style="--n:' + hand.length + '">';
		var dealtCards = 0;
		hand.forEach(function (card) {
			var legal = choosing && game.request.choices.indexOf(card) !== -1;
			var fresh = dealing && dealing.fresh.indexOf(card) !== -1;
			html += cardHtml(card, (choosing ? (legal ? 'ok' : 'no') : '') + (fresh ? ' dealt' : ''), 'button').replace(
				'<button ',
				'<button ' + (legal ? '' : 'disabled ') + (fresh ? 'style="' + dealStyle(me, dealtCards++) + '" ' : ''),
			);
		});
		html += '</div>';
		mine.innerHTML = html;
	}

	function renderLobby(view) {
		var html = '<div class="pl-panel"><h2>' + esc(view.tableName) + '</h2>';
		if (view.blocker) {
			html +=
				'<p>' +
				(view.blocker === 'gameMode'
					? 'Seules les tables de Belote se jouent en ligne : celle-ci se joue avec de vraies cartes.'
					: 'La partie en ligne se joue à quatre, en deux équipes de deux.') +
				'</p><a class="pl-button" href="/table?tableId=' + tableId + '">Compteur de points</a>';
		} else {
			html += '<p>Les partenaires sont face à face. Chacun joue sur son téléphone.</p><div class="pl-lobby">';
			for (var seat = 0; seat < 4; seat++) html += seatHtml(view, seat, true);
			html += '</div>';
			html +=
				view.me === null
					? '<p class="quiet">La partie n’a pas encore commencé.</p>'
					: '<button type="button" class="pl-button primary big" data-action="start">Distribuer les cartes</button>' +
						'<p class="quiet">La partie va jusqu’à ' + view.pointsLimit + ' points. Les scores sont notés automatiquement.</p>';
		}
		html += '</div>';
		felt.innerHTML = html;
	}

	function dealRows(view, deal) {
		var attack = deal.taker % 2;
		var first = view.me === null ? 0 : view.me % 2;
		var cell = function (team, forAttack, forDefense) {
			return team === attack ? forAttack : forDefense;
		};
		var row = function (label, values, strong) {
			return (
				'<tr' + (strong ? ' class="strong"' : '') + '><th>' + label + '</th>' +
				[first, 1 - first].map(function (team) { return '<td>' + values(team) + '</td>'; }).join('') +
				'</tr>'
			);
		};
		return (
			'<table class="pl-table"><thead><tr><th></th>' +
			[first, 1 - first].map(function (team) { return '<th>' + teamDot(view, team) + teamLabel(view, team) + '</th>'; }).join('') +
			'</tr></thead><tbody>' +
			row('Plis', function (team) { return cell(team, deal.attackTricks, 8 - deal.attackTricks); }) +
			row('Points des cartes', function (team) { return cell(team, deal.attack, deal.defense); }) +
			row('Belote', function (team) { return deal.belote === team ? '+20' : '–'; }) +
			row('Marqué', function (team) { return cell(team, deal.scoreAttack, deal.scoreDefense); }, true) +
			row('Total', function (team) { return deal.points[team]; }, true) +
			'</tbody></table>'
		);
	}

	function renderOverlay(view) {
		var game = view.game;
		var html = '';
		if (overlay === 'summary' && game.deals.length) {
			var deal = game.deals[game.deals.length - 1];
			var taker = view.players[deal.taker];
			var title = RESULTS[deal.result];
			html = '<div class="pl-modal"><div class="pl-sheet">';
			if (game.over) {
				var winner = game.over.winner;
				var won = view.me !== null && winner === view.me % 2;
				html +=
					'<h2 class="' + (won || view.me === null ? 'won' : 'lost') + '">' +
					(view.me === null
						? 'Victoire de l’équipe ' + esc(view.teamNames[winner])
						: won
							? '🏆 Victoire !'
							: 'Défaite…') +
					'</h2><p class="final">' + game.points[view.me === null ? 0 : view.me % 2] + ' – ' + game.points[view.me === null ? 1 : 1 - (view.me % 2)] + '</p>';
			}
			html +=
				'<h3>' + title + '</h3><p>' + esc(taker.pseudo) + ' avait pris à ' + suitHtml(deal.trump) + ' ' + SUITS[deal.trump].name.toLowerCase() +
				' · dix de der pour ' + esc(view.players[deal.lastTrick].pseudo) + '</p>' +
				dealRows(view, deal);
			if (deal.litige) {
				html += '<p class="quiet">⚖ ' + deal.litige + ' points en litige : ils iront au vainqueur de la prochaine donne.</p>';
			} else if (deal.litigeBefore) {
				html += '<p class="quiet">Dont ' + deal.litigeBefore + ' points du litige précédent.</p>';
			}
			if (game.tieBreak && game.request.kind === 'deal') {
				html += '<p class="quiet">🤝 Égalité à ' + game.points[0] + ' partout : on rejoue une donne pour se départager.</p>';
			}
			html += '<div class="pl-row">';
			if (game.over) {
				html +=
					(view.me !== null ? '<button type="button" class="pl-button primary" data-action="finish">Terminer la table</button>' : '') +
					'<button type="button" class="pl-button" data-action="close">Voir la table</button>';
			} else {
				html +=
					(view.me !== null && game.request.kind === 'deal' ? '<button type="button" class="pl-button primary" data-answer="deal">Donne suivante</button>' : '') +
					'<button type="button" class="pl-button" data-action="close">Voir la table</button>';
			}
			html += '</div></div></div>';
		} else if (overlay === 'sheet') {
			var first = view.me === null ? 0 : view.me % 2;
			html =
				'<div class="pl-modal"><div class="pl-sheet"><h3>Feuille de score</h3>' +
				(game.deals.length
					? '<table class="pl-table"><thead><tr><th>Donne</th><th>Preneur</th><th>' + teamDot(view, first) + teamLabel(view, first) + '</th><th>' +
						teamDot(view, 1 - first) + teamLabel(view, 1 - first) + '</th></tr></thead><tbody>' +
						game.deals
							.map(function (deal) {
								var attack = deal.taker % 2;
								var score = function (team) {
									return team === attack ? deal.scoreAttack : deal.scoreDefense;
								};
								return (
									'<tr><td>' + (deal.number + 1) + '</td><td>' + suitHtml(deal.trump) + ' ' + esc(view.players[deal.taker].pseudo) +
									' <span class="quiet">' + RESULTS[deal.result].toLowerCase() + '</span></td><td>' + score(first) + '</td><td>' + score(1 - first) + '</td></tr>'
								);
							})
							.join('') +
						'<tr class="strong"><th colspan="2">Total</th><td>' + game.points[first] + '</td><td>' + game.points[1 - first] + '</td></tr></tbody></table>'
					: '<p class="quiet">Aucune donne terminée.</p>') +
				'<p class="quiet">Partie en ' + view.pointsLimit + ' points.</p>' +
				'<div class="pl-row"><button type="button" class="pl-button" data-action="close">Fermer</button></div></div></div>';
		} else if (overlay === 'lastTrick') {
			var last = game.lastTrick;
			html = '<div class="pl-modal"><div class="pl-sheet"><h3>Dernier pli</h3>';
			if (last) {
				html +=
					'<div class="pl-last">' +
					last.plays
						.map(function (play) {
							return (
								'<figure class="' + (play.position === last.master ? 'master' : '') + '">' + cardHtml(play.card) + '<figcaption>' +
								esc(view.players[play.position].pseudo) + '</figcaption></figure>'
							);
						})
						.join('') +
					'</div><p class="quiet">Pli ' + last.number + ', remporté par ' + esc(view.players[last.master].pseudo) + '.</p>';
			} else {
				html += '<p class="quiet">Aucun pli joué dans cette donne.</p>';
			}
			html += '<div class="pl-row"><button type="button" class="pl-button" data-action="close">Fermer</button></div></div></div>';
		} else if (overlay === 'menu') {
			html =
				'<div class="pl-modal"><div class="pl-sheet menu"><h3>' + esc(view.tableName) + '</h3>' +
				'<button type="button" class="pl-button" data-action="lastTrick">Dernier pli</button>' +
				'<button type="button" class="pl-button" data-action="sheet">Feuille de score</button>' +
				(view.me !== null && !view.players[view.me].bot
					? '<button type="button" class="pl-button" data-action="bot-me">🤖 Laisser le bot jouer pour moi</button>'
					: '') +
				'<a class="pl-button" href="/table?tableId=' + tableId + '">Compteur de points</a>' +
				'<a class="pl-button" href="/rules">Règles</a>' +
				'<a class="pl-button" href="/">Retour à l’accueil</a>' +
				'<div class="pl-row"><button type="button" class="pl-button primary" data-action="close">Fermer</button></div></div></div>';
		}
		overlayRoot.innerHTML = html;
	}

	// ----- what the player does -----

	document.addEventListener('click', function (event) {
		if (gone || !shown) return;
		var target = event.target.closest('[data-answer], [data-action], .pl-hand .card, .pl-modal');
		if (!target) return;
		var game = shown.game;

		if (target.classList.contains('pl-modal')) {
			// a tap beside the sheet closes it
			if (event.target === target) {
				overlay = null;
				render();
			}
			return;
		}
		if (target.dataset.answer) {
			if (!settled()) return;
			overlay = null;
			send('/table/game/play', { answer: target.dataset.answer });
			render();
			return;
		}
		if (target.classList.contains('card')) {
			if (!settled() || !game || game.request.kind !== 'play' || game.request.position !== shown.me) return;
			if (game.request.choices.indexOf(target.dataset.card) === -1) {
				toast('Cette carte ne peut pas être jouée');
				return;
			}
			send('/table/game/play', { answer: target.dataset.card });
			render();
			return;
		}
		switch (target.dataset.action) {
			case 'start':
				send('/table/game/start', {});
				break;
			case 'menu':
			case 'sheet':
			case 'lastTrick':
			case 'summary':
				overlay = target.dataset.action;
				break;
			case 'close':
				overlay = null;
				break;
			case 'bot-on':
				send('/table/game/bot', { seat: parseInt(target.dataset.seat, 10), on: true });
				break;
			case 'bot-me':
				overlay = null;
				send('/table/game/bot', { seat: shown.me, on: true });
				break;
			case 'bot-off':
				send('/table/game/bot', { seat: target.dataset.seat === undefined ? shown.me : parseInt(target.dataset.seat, 10), on: false });
				break;
			case 'finish':
				sending = true;
				api('/table/game/finish', {}).then(function (result) {
					if (result.status === 200) {
						location.href = '/';
						return;
					}
					sending = false;
					toast(result.data.message || 'Erreur', 'error');
					refresh();
				});
				break;
		}
		render();
	});

	document.addEventListener('keydown', function (event) {
		if (event.key === 'Escape' && overlay) {
			overlay = null;
			render();
		}
	});

	// ----- start -----

	if (Number.isNaN(tableId)) {
		leave(404);
		return;
	}
	// the card images are small: having them all ready avoids blank cards when a trick falls
	Object.keys(SUITS).forEach(function (suit) {
		Object.keys(VALUE_NAMES).forEach(function (value) {
			new Image().src = '/cards/' + suit + '_' + (value.length === 1 ? '0' + value : value) + '.png';
		});
	});
	refresh()
		.then(connect)
		.catch(function () {
			felt.innerHTML = '<div class="pl-panel"><h2>Connexion impossible</h2><a class="pl-button primary" href="">Réessayer</a></div>';
		});
})();
