const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { expect } = require('chai');
const AnyList = require('../lib/index');

// Runs against a local HTTP server standing in for www.anylist.com, so it needs
// no credentials and sends AnyList no traffic.
describe('user data cache', function() {
	const pb = new AnyList({ email: 'x', password: 'x' }).protobuf;
	const userData = fields => new pb.PBUserDataResponse(fields).toBuffer();
	const fullResponse = userData({
		shoppingListsResponse: {
			newLists: [{ identifier: 'groceries', name: 'Groceries', timestamp: 1, items: [] }],
			listResponses: [],
		},
		recipeDataResponse: {
			recipeDataId: 'recipe-data',
			timestamp: 7,
			recipes: [{ identifier: 'soup', name: 'Soup' }],
			recipeCollections: [{ identifier: 'dinners', name: 'Dinners', recipeIds: ['soup'] }],
		},
		starterListsResponse: {
			recentItemListsResponse: { listResponses: [] },
			favoriteItemListsResponse: { listResponses: [] },
		},
		mealPlanningCalendarResponse: { calendarId: 'calendar', responseVersion: 1, logicalTimestamp: 3 },
	});

	let server;
	let baseUrl;
	let requests;
	let respond;

	before(async function() {
		server = http.createServer((req, res) => {
			const chunks = [];
			req.on('data', chunk => chunks.push(chunk));
			req.on('end', () => {
				const request = { url: req.url, body: Buffer.concat(chunks), authorization: req.headers.authorization };
				requests.push(request);
				respond(request, res);
			});
		});
		await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
		baseUrl = `http://127.0.0.1:${server.address().port}`;
	});

	after(function() {
		server.close();
	});

	let anyList;
	beforeEach(function() {
		requests = [];
		respond = (request, res) => res.end(request.url === '/data/user-data/get' ? fullResponse : '');
		anyList = new AnyList({ email: 'x', password: 'x', credentialsFile: null });
		anyList.clientId = 'test-client';
		anyList.accessToken = 'test-token';
		anyList.client = anyList.client.extend({ prefixUrl: baseUrl });
		anyList.authClient = anyList.authClient.extend({ prefixUrl: baseUrl });
	});

	const userDataRequests = () => requests.filter(r => r.url === '/data/user-data/get');
	// The multipart part named `name`, or undefined.
	const formPart = (body, name) => {
		const text = body.toString('latin1');
		const start = text.indexOf(`name="${name}"`);
		if (start === -1) {
			return undefined;
		}

		const dataStart = text.indexOf('\r\n\r\n', start) + 4;
		const dataEnd = text.indexOf('\r\n--', dataStart);
		return Buffer.from(text.slice(dataStart, dataEnd), 'latin1');
	};

	it('logs each AnyList call with its bytes', async function() {
		const logged = [];
		const {error} = console;
		console.error = (...args) => logged.push(args.join(' '));
		try {
			await anyList.getLists();
		} finally {
			console.error = error;
		}

		const sent = userDataRequests()[0].body.length;
		const line = logged.find(l => l.startsWith('[anylist] POST /data/user-data/get'));
		expect(line).to.match(new RegExp(`^\\[anylist\\] POST /data/user-data/get → 200 sent:${sent}B received:${fullResponse.length}B \\(\\d+ms\\)$`));
	});

	it('logs the bytes of each domain a sync received', async function() {
		const logged = [];
		const {error} = console;
		console.error = (...args) => logged.push(args.join(' '));
		try {
			await anyList.getLists();
		} finally {
			console.error = error;
		}

		const response = pb.PBUserDataResponse.decode(fullResponse);
		const size = name => response[name].toBuffer().length;
		expect(logged).to.include(`[anylist] user data received shoppingListsResponse:${size('shoppingListsResponse')}B recipeDataResponse:${size('recipeDataResponse')}B mealPlanningCalendarResponse:${size('mealPlanningCalendarResponse')}B starterListsResponse:${size('starterListsResponse')}B`);
	});

	it('logs which shopping lists a sync resent and how', async function() {
		respond = (request, res) => res.end(request.url === '/data/user-data/get' ? userData({
			shoppingListsResponse: {
				newLists: [],
				modifiedLists: [{ identifier: 'groceries-list', name: 'Groceries', timestamp: 2, items: [] }],
				unmodifiedIds: ['other'],
				listResponses: [{ listId: 'groceries-list', isFullSync: true, logicalTimestamp: 4 }],
			},
		}) : '');
		const logged = [];
		const {error} = console;
		console.error = (...args) => logged.push(args.join(' '));
		try {
			await anyList.getLists();
		} finally {
			console.error = error;
		}

		const detail = new pb.PBListResponse({ listId: 'groceries-list', isFullSync: true, logicalTimestamp: 4 }).toBuffer();
		expect(logged).to.include(`[anylist] shopping lists new:0 modified:1 unmodified:1 grocerie:full:${detail.length}B`);
	});

	it('fetches on every refresh while no websocket is open', async function() {
		await anyList.getLists();
		await anyList.getLists();
		expect(userDataRequests()).to.have.length(2);
	});

	it('reuses the data while the websocket is open and nothing changed', async function() {
		anyList._webSocketOpen = true;
		await anyList.getLists();
		await anyList.getLists();
		await anyList.getRecipes(true);
		await anyList.getMealPlanningCalendarEvents(true);
		expect(userDataRequests()).to.have.length(1);
	});

	it('fetches again after a push marks the data stale', async function() {
		anyList._webSocketOpen = true;
		await anyList.getLists();
		anyList._onWebSocketMessage('refresh-user-recipe-data');
		await anyList.getRecipes(true);
		expect(userDataRequests()).to.have.length(2);
	});

	it('ignores heartbeats', async function() {
		anyList._webSocketOpen = true;
		await anyList.getLists();
		anyList._onWebSocketMessage('--heartbeat--');
		await anyList.getLists();
		expect(userDataRequests()).to.have.length(1);
	});

	it('fetches again after this client writes', async function() {
		anyList._webSocketOpen = true;
		await anyList.getLists();
		await anyList.client.post('data/shopping-lists/update');
		await anyList.getLists();
		expect(userDataRequests()).to.have.length(2);
	});

	it('sends what it has after the first download', async function() {
		await anyList.getLists();
		await anyList.getLists();
		const [first, second] = userDataRequests();

		expect(formPart(first.body, 'timestamps')).to.equal(undefined);
		expect(formPart(first.body, 'client_info')).to.not.equal(undefined);

		const timestamps = pb.PBUserDataClientTimestamps.decode(formPart(second.body, 'timestamps'));
		expect(timestamps.shoppingListTimestamps.timestamps.map(t => [t.identifier, t.timestamp]))
			.to.deep.equal([['groceries', 1]]);
		expect(timestamps.userRecipeDataTimestamp.identifier).to.equal('recipe-data');
		expect(timestamps.userRecipeDataTimestamp.timestamp).to.equal(7);
		expect(timestamps.mealPlanningCalendarTimestamp.logicalTimestamp.toNumber()).to.equal(3);
	});

	it('keeps its data when AnyList answers 304', async function() {
		await anyList.getLists();
		respond = (request, res) => {
			res.statusCode = 304;
			res.end();
		};

		const lists = await anyList.getLists();
		expect(lists.map(l => l.name)).to.deep.equal(['Groceries']);
		expect((await anyList.getRecipes(true)).map(r => r.name)).to.deep.equal(['Soup']);
	});

	it('merges a partial response into what it has', async function() {
		await anyList.getLists();
		respond = (request, res) => res.end(userData({
			shoppingListsResponse: {
				newLists: [{ identifier: 'hardware', name: 'Hardware', timestamp: 2, items: [] }],
				modifiedLists: [{ identifier: 'groceries', name: 'Food', timestamp: 3, items: [] }],
			},
		}));

		const lists = await anyList.getLists();
		expect(lists.map(l => l.name)).to.deep.equal(['Food', 'Hardware']);
		// Domains missing from the response are unchanged.
		expect((await anyList.getRecipes(true)).map(r => r.name)).to.deep.equal(['Soup']);
	});

	it('shares one request between concurrent refreshes', async function() {
		await Promise.all([anyList.getLists(), anyList.getRecipes(true), anyList.getLists()]);
		expect(userDataRequests()).to.have.length(1);
	});

	it('fetches again when a push arrives during a shared request', async function() {
		anyList._webSocketOpen = true;
		respond = (request, res) => {
			if (userDataRequests().length === 1) {
				anyList._onWebSocketMessage('refresh-shopping-lists');
			}

			res.end(fullResponse);
		};

		await Promise.all([anyList.getLists(), anyList.getLists()]);
		await anyList.getLists();
		// The push during the first download forces exactly one more.
		expect(userDataRequests()).to.have.length(2);
	});

	it('makes a refresh during a sync wait for it', async function() {
		anyList._webSocketOpen = true;
		await anyList.getLists();
		anyList._onWebSocketMessage('refresh-shopping-lists');
		let release;
		const syncArrived = new Promise(resolve => {
			respond = (request, res) => {
				release = () => res.end(userData({
					shoppingListsResponse: {
						newLists: [{ identifier: 'costco', name: 'Costco', timestamp: 2, items: [] }],
						listResponses: [],
					},
				}));
				resolve();
			};
		});

		const first = anyList.getLists();
		await syncArrived;
		// The sync has cleared the stale mark; this refresh must still wait for it.
		const second = anyList.getLists();
		release();
		await first;
		expect((await second).map(l => l.name)).to.include('Costco');
		expect(userDataRequests()).to.have.length(2);
	});

	it('fetches again when a write lands after a sync started', async function() {
		anyList._webSocketOpen = true;
		await anyList.getLists();
		let release;
		const writeArrived = new Promise(resolve => {
			respond = (request, res) => {
				if (request.url === '/data/shopping-lists/update') {
					release = () => res.end('');
					resolve();
				} else {
					res.end(fullResponse);
				}
			};
		});

		const write = anyList.client.post('data/shopping-lists/update');
		await writeArrived;
		// This sync is answered before the write lands, so it misses the write.
		await anyList.getLists();
		release();
		await write;
		await anyList.getLists();
		expect(userDataRequests()).to.have.length(3);
	});

	it('fetches again after a failed sync', async function() {
		anyList._webSocketOpen = true;
		await anyList.getLists();
		anyList._onWebSocketMessage('refresh-shopping-lists');
		const succeed = respond;
		respond = (request, res) => {
			res.statusCode = 500;
			res.end();
		};

		let failed = false;
		await anyList.getLists().catch(() => {
			failed = true;
		});
		expect(failed).to.equal(true);
		respond = succeed;
		await anyList.getLists();
		expect(userDataRequests()).to.have.length(3);
	});

	it('reads recipes from the account data without a refresh', async function() {
		await anyList.getLists();
		expect((await anyList.getRecipes()).map(r => r.name)).to.deep.equal(['Soup']);
	});

	it('gives recipes and collections the recipe data id from the first read', async function() {
		const [recipe] = await anyList.getRecipes(true);
		expect(recipe.recipeDataId).to.equal('recipe-data');
		const [collection] = await anyList.getRecipeCollections(true);
		expect(collection.recipeDataId).to.equal('recipe-data');
	});

	it('gives a new recipe the recipe data id before any read', async function() {
		const recipe = await anyList.createRecipe({ name: 'Bread' });
		expect(recipe.recipeDataId).to.equal('recipe-data');
	});

	it('keeps a meal plan date in any time zone', async function() {
		respond = (request, res) => res.end(userData({
			mealPlanningCalendarResponse: {
				calendarId: 'calendar',
				responseVersion: 1,
				events: [{ identifier: 'dinner', calendarId: 'calendar', date: '2099-08-15' }],
			},
		}));
		const timeZone = process.env.TZ;
		try {
			for (const zone of ['Pacific/Pago_Pago', 'America/Los_Angeles', 'Europe/Berlin', 'Asia/Kolkata', 'Pacific/Kiritimati']) {
				process.env.TZ = zone;
				// eslint-disable-next-line no-await-in-loop
				const [event] = await anyList.getMealPlanningCalendarEvents(true);
				expect(event._encode().date, zone).to.equal('2099-08-15');
				expect(event.date.toISOString().slice(0, 10), zone).to.equal('2099-08-15');
				expect(event.date.getDate(), zone).to.equal(15);
				// A full timestamp is that instant, as before.
				// eslint-disable-next-line no-await-in-loop
				expect((await anyList.createEvent({ date: '2026-12-20T02:00:00Z' })).date.toISOString(), zone).to.equal('2026-12-20T02:00:00.000Z');
			}
		} finally {
			if (timeZone === undefined) {
				delete process.env.TZ;
			} else {
				process.env.TZ = timeZone;
			}
		}
	});

	it('leaves its data alone when a collection edit fails', async function() {
		anyList._webSocketOpen = true;
		const [collection] = await anyList.getRecipeCollections(true);
		respond = (request, res) => {
			res.statusCode = 500;
			res.end();
		};

		let failed = false;
		await collection.addRecipe('bread').catch(() => {
			failed = true;
		});
		expect(failed).to.equal(true);
		expect(anyList._userData.recipeCollections.get('dinners').recipeIds).to.deep.equal(['soup']);
	});

	it('resumes from its saved copy with a sync, not a download', async function() {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anylist-js-test-'));
		const userDataFile = path.join(dir, 'user-data.json');
		const newClient = () => {
			const client = new AnyList({ email: 'x', password: 'x', credentialsFile: null, userDataFile });
			client.clientId = 'test-client';
			client.accessToken = 'test-token';
			client.uid = 'user-a';
			client.client = client.client.extend({ prefixUrl: baseUrl });
			return client;
		};

		const first = newClient();
		await first.getLists();

		const second = newClient();
		await second._loadUserData();
		respond = (request, res) => {
			res.statusCode = 304;
			res.end();
		};

		const lists = await second.getLists();
		expect(lists.map(l => l.name)).to.deep.equal(['Groceries']);
		expect((await second.getRecipeCollections(true)).map(c => c.recipeIds)).to.deep.equal([['soup']]);
		expect(second._userData.mealPlanLogicalTimestamp.toNumber()).to.equal(3);
		const [, resumed] = userDataRequests();
		expect(formPart(resumed.body, 'timestamps')).to.not.equal(undefined);
		expect((fs.statSync(userDataFile).mode & 0o777).toString(8)).to.equal('600');
	});

	it('ignores a saved copy from another account', async function() {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anylist-js-test-'));
		const userDataFile = path.join(dir, 'user-data.json');
		const first = new AnyList({ email: 'x', password: 'x', credentialsFile: null, userDataFile });
		Object.assign(first, { clientId: 'c', accessToken: 't', uid: 'user-a' });
		first.client = first.client.extend({ prefixUrl: baseUrl });
		await first.getLists();

		const second = new AnyList({ email: 'x', password: 'x', credentialsFile: null, userDataFile });
		second.uid = 'user-b';
		await second._loadUserData();
		expect(second._userData.loadedOnce).to.equal(false);
	});

	it('resends the form after refreshing an expired token', async function() {
		respond = (request, res) => {
			if (request.url === '/auth/token/refresh') {
				res.end(JSON.stringify({ access_token: 'new-token', refresh_token: 'new-refresh' }));
			} else if (request.authorization === 'Bearer new-token') {
				res.end(fullResponse);
			} else {
				res.statusCode = 401;
				res.end();
			}
		};

		anyList.refreshToken = 'old-refresh';
		const lists = await anyList.getLists();
		expect(lists.map(l => l.name)).to.deep.equal(['Groceries']);
		const [, retried] = userDataRequests();
		expect(formPart(retried.body, 'client_info')).to.not.equal(undefined);
	});

	describe('saving an item', function() {
		const failNextUpdate = () => {
			const ok = respond;
			respond = (request, res) => {
				if (request.url !== '/data/shopping-lists/update') {
					return ok(request, res);
				}

				respond = ok;
				res.statusCode = 500;
				res.end();
			};
		};

		// Hold the next update at the server; `arrived` resolves once it is in flight.
		const holdNextUpdate = ({ fail = false } = {}) => {
			const ok = respond;
			let release;
			const arrived = new Promise(resolve => {
				respond = (request, res) => {
					if (request.url !== '/data/shopping-lists/update') {
						return ok(request, res);
					}

					respond = ok;
					release = () => {
						res.statusCode = fail ? 500 : 200;
						res.end();
					};

					resolve();
				};
			});
			return { arrived, release: () => release() };
		};

		const cases = [
			{
				name: 'sends a field set twice once',
				async run(item) {
					item.name = 'Oat milk';
					item.name = 'Whole milk';
					await item.save();
				},
				sent: [['set-list-item-name=Whole milk']],
			},
			{
				name: 'sends only what changed since the last save',
				async run(item) {
					item.name = 'Oat milk';
					await item.save();
					item.checked = true;
					await item.save();
				},
				sent: [['set-list-item-name=Oat milk'], ['set-list-item-checked=y']],
			},
			{
				name: 'sends nothing when nothing changed',
				async run(item) {
					await item.save();
				},
				sent: [],
			},
			{
				name: 'keeps a change made while a save is in flight',
				async run(item) {
					item.name = 'Oat milk';
					const held = holdNextUpdate();
					const saving = item.save();
					await held.arrived;
					item.checked = true;
					held.release();
					await saving;
					await item.save();
				},
				sent: [['set-list-item-name=Oat milk'], ['set-list-item-checked=y']],
			},
			{
				name: 'keeps a change made while two saves are in flight',
				async run(item) {
					item.name = 'Oat milk';
					const held = holdNextUpdate();
					const first = item.save();
					const second = item.save();
					await held.arrived;
					item.checked = true;
					held.release();
					await Promise.all([first, second]);
					await item.save();
				},
				sent: [['set-list-item-name=Oat milk'], ['set-list-item-checked=y']],
			},
			{
				name: 'resends a failed save',
				async run(item) {
					item.name = 'Oat milk';
					failNextUpdate();
					await item.save().catch(() => {});
					await item.save();
				},
				sent: [['set-list-item-name=Oat milk'], ['set-list-item-name=Oat milk']],
			},
			{
				name: 'resends a failed save with a change made during it',
				async run(item) {
					item.name = 'Oat milk';
					const held = holdNextUpdate({ fail: true });
					const saving = item.save();
					await held.arrived;
					item.checked = true;
					held.release();
					await saving.catch(() => {});
					await item.save();
				},
				sent: [['set-list-item-name=Oat milk'], ['set-list-item-name=Oat milk', 'set-list-item-checked=y']],
			},
			{
				name: 'keeps a batch that could not be sent',
				async run(item) {
					item.name = 'Oat milk';
					item.details = null;
					await item.save().catch(() => {});
					item.details = 'organic';
					await item.save();
				},
				sent: [['set-list-item-name=Oat milk', 'set-list-item-details=organic']],
			},
			{
				name: 'drops a failed batch that a later save sent',
				async run(item) {
					item.name = 'Oat milk';
					const held = holdNextUpdate({ fail: true });
					const failing = item.save();
					await held.arrived;
					item.name = 'Whole milk';
					const saving = item.save();
					held.release();
					await failing.catch(() => {});
					await saving;
					item.checked = true;
					await item.save();
				},
				sent: [['set-list-item-name=Oat milk'], ['set-list-item-name=Whole milk'], ['set-list-item-checked=y']],
			},
			{
				name: 'keeps a custom category assigned while a failing save is in flight',
				async run(item) {
					item.categoryMatchId = 'dairy';
					const held = holdNextUpdate({ fail: true });
					const saving = item.save();
					await held.arrived;
					const assigning = item.assignToCustomCategory({ categoryGroupId: 'g', categoryId: 'c', matchId: 'custom' });
					// Time for an assignment that doesn't wait for the save to finish first.
					await new Promise(resolve => setTimeout(resolve, 50));
					held.release();
					await saving.catch(() => {});
					await assigning;
					item.checked = true;
					await item.save();
				},
				sent: [['set-list-item-category-match-id=dairy'], ['update-list-item'], ['set-list-item-checked=y']],
			},
			{
				name: 'sends the value a field had when save was called',
				async run(item) {
					item.name = 'Oat milk';
					const saving = item.save();
					item.name = 'Whole milk';
					await saving;
					await item.save();
				},
				sent: [['set-list-item-name=Oat milk'], ['set-list-item-name=Whole milk']],
			},
			{
				name: 'keeps a category set after an assignment was called',
				async run(item) {
					const assigning = item.assignToCustomCategory({ categoryGroupId: 'g', categoryId: 'c', matchId: 'custom' });
					item.categoryMatchId = 'dairy';
					await Promise.all([assigning, item.save()]);
				},
				sent: [['update-list-item'], ['set-list-item-category-match-id=dairy']],
			},
			{
				name: 'sends a store change after a category assignment called before it',
				async run(item) {
					const held = holdNextUpdate();
					item.name = 'Oat milk';
					const saving = item.save();
					await held.arrived;
					const assigning = item.assignToCustomCategory({ categoryGroupId: 'g', categoryId: 'c', matchId: 'custom' });
					const storing = item.setStores(['costco']);
					held.release();
					await Promise.all([saving, assigning, storing]);
				},
				sent: [['set-list-item-name=Oat milk'], ['update-list-item'], ['add-list-item-store-id=costco']],
			},
			{
				name: 'rejects an assignment it cannot encode',
				async run(item) {
					const result = item.assignToCustomCategory();
					expect(result).to.be.an.instanceof(Promise);
					await result.then(() => {
						throw new Error('resolved');
					}, () => {});
				},
				sent: [],
			},
			{
				name: 'drops a failed change that a later category assignment sent',
				async run(item) {
					item.name = 'Oat milk';
					const held = holdNextUpdate({ fail: true });
					const saving = item.save();
					await held.arrived;
					const assigning = item.assignToCustomCategory({ categoryGroupId: 'g', categoryId: 'c', matchId: 'custom' });
					held.release();
					await saving.catch(() => {});
					await assigning;
					item.checked = true;
					await item.save();
				},
				sent: [['set-list-item-name=Oat milk'], ['update-list-item'], ['set-list-item-checked=y']],
			},
			{
				name: 'keeps a failed change when the assignment that carried it fails too',
				async run(item) {
					item.name = 'Oat milk';
					const held = holdNextUpdate({ fail: true });
					const saving = item.save();
					await held.arrived;
					failNextUpdate();
					const assigning = item.assignToCustomCategory({ categoryGroupId: 'g', categoryId: 'c', matchId: 'custom' });
					held.release();
					await saving.catch(() => {});
					await assigning.catch(() => {});
					await item.save();
				},
				sent: [['set-list-item-name=Oat milk'], ['update-list-item'], ['set-list-item-name=Oat milk']],
			},
		];

		for (const c of cases) {
			it(c.name, async function() {
				const item = anyList.createItem({ identifier: 'milk', listId: 'groceries', name: 'Milk' });
				await c.run(item);
				const sent = requests
					.filter(r => r.url === '/data/shopping-lists/update')
					.map(r => pb.PBListOperationList.decode(formPart(r.body, 'operations')).operations
						.map(o => o.updatedValue ? `${o.metadata.handlerId}=${o.updatedValue}` : o.metadata.handlerId));
				expect(sent).to.deep.equal(c.sent);
			});
		}
	});

	it('refreshes the access token once for concurrent 401s', async function() {
		respond = (request, res) => {
			if (request.url === '/auth/token/refresh') {
				res.end(JSON.stringify({ access_token: 'new-token', refresh_token: 'new-refresh' }));
				return;
			}

			if (request.authorization !== 'Bearer new-token') {
				res.statusCode = 401;
				res.end();
				return;
			}

			res.end('');
		};

		anyList.refreshToken = 'old-refresh';
		await Promise.all([
			anyList.client.post('data/shopping-lists/update'),
			anyList.client.post('data/shopping-lists/update'),
		]);
		expect(requests.filter(r => r.url === '/auth/token/refresh')).to.have.length(1);
	});
});
