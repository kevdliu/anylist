const http = require('http');
const { expect } = require('chai');
const WS = require('ws');
const AnyList = require('../lib/index');

// A local server stands in for AnyList's websocket and token endpoint.
describe('websocket', function() {
	const pb = new AnyList({ email: 'x', password: 'x' }).protobuf;
	const userDataBody = new pb.PBUserDataResponse({
		shoppingListsResponse: { newLists: [], listResponses: [] },
		starterListsResponse: {
			recentItemListsResponse: { listResponses: [] },
			favoriteItemListsResponse: { listResponses: [] },
		},
	}).toBuffer();
	let server;
	let wss;
	let baseUrl;
	let connections;
	let clientIds;
	let onConnection;
	let userDataRequests;
	let refreshFails;

	before(async function() {
		server = http.createServer((req, res) => {
			if (req.url === '/data/user-data/get') {
				userDataRequests++;
				res.end(userDataBody);
				return;
			}

			if (req.url === '/auth/token/refresh') {
				if (refreshFails) {
					// Slower than the first reconnect delay, so the reconnect waits for it.
					setTimeout(() => {
						res.statusCode = 500;
						res.end();
					}, 700);
					return;
				}

				res.end(JSON.stringify({ access_token: 'new-token', refresh_token: 'new-refresh' }));
				return;
			}

			res.statusCode = 404;
			res.end();
		});
		wss = new WS.Server({ server });
		wss.on('connection', (socket, req) => {
			connections.push(req.headers.authorization);
			clientIds.push(req.headers['x-anyleaf-client-identifier']);
			onConnection(socket);
		});
		await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
		baseUrl = `127.0.0.1:${server.address().port}`;
	});

	after(function() {
		wss.close();
		server.close();
	});

	const newClient = (clientId, accessToken) => {
		const client = new AnyList({ email: 'x', password: 'x', credentialsFile: null });
		client.clientId = clientId;
		client.accessToken = accessToken;
		client.refreshToken = 'old-refresh';
		client.authClient = client.authClient.extend({ prefixUrl: `http://${baseUrl}` });
		client._webSocketUrl = `ws://${baseUrl}`;
		client.client = client.client.extend({ prefixUrl: `http://${baseUrl}` });
		return client;
	};

	let anyList;
	beforeEach(function() {
		connections = [];
		clientIds = [];
		userDataRequests = 0;
		refreshFails = false;
		anyList = newClient('test-client', 'old-token');
	});

	afterEach(function() {
		anyList.teardown();
	});

	const waitFor = async condition => {
		const deadline = Date.now() + 3000;
		while (!condition()) {
			if (Date.now() > deadline) {
				throw new Error('timed out');
			}

			// eslint-disable-next-line no-await-in-loop
			await new Promise(resolve => setTimeout(resolve, 10));
		}
	};

	it('logs each connection with the messages and bytes it received', async function() {
		const logged = [];
		const {error} = console;
		console.error = (...args) => logged.push(args.join(' '));
		onConnection = socket => {
			if (connections.length === 1) {
				socket.send('refresh-shopping-lists');
				setTimeout(() => socket.close(4000), 50);
			}
		};

		try {
			anyList._setupWebSocket();
			await waitFor(() => connections.length === 2 && logged.filter(l => l === '[anylist] websocket open').length === 2);
		} finally {
			console.error = error;
		}

		expect(logged).to.include('[anylist] websocket closed code:4000 messages:1 received:22B');
	});

	it('refreshes the token and reconnects with it after a 4010 close', async function() {
		onConnection = socket => {
			if (connections.length === 1) {
				socket.close(4010);
			}
		};

		anyList._setupWebSocket();
		await waitFor(() => connections.length === 2);
		expect(connections).to.deep.equal(['Bearer old-token', 'Bearer new-token']);
	});

	it('reconnects with the token it has when the refresh after a 4010 close fails', async function() {
		refreshFails = true;
		onConnection = socket => {
			if (connections.length === 1) {
				socket.close(4010);
			}
		};

		anyList._setupWebSocket();
		await waitFor(() => connections.length === 2);
		expect(connections).to.deep.equal(['Bearer old-token', 'Bearer old-token']);
	});

	it('connects each account with its own client id and token', async function() {
		const other = newClient('client-b', 'token-b');
		anyList.clientId = 'client-a';
		anyList.accessToken = 'token-a';
		// The first connection of account A closes, so A reconnects.
		onConnection = socket => {
			if (connections.at(-1) === 'Bearer token-a' && connections.filter(a => a === 'Bearer token-a').length === 1) {
				socket.close();
			}
		};

		try {
			anyList._setupWebSocket();
			other._setupWebSocket();
			await waitFor(() => connections.length === 3);
		} finally {
			other.teardown();
		}

		expect(connections.map((auth, i) => `${clientIds[i]} ${auth}`)).to.have.members([
			'client-a Bearer token-a',
			'client-a Bearer token-a',
			'client-b Bearer token-b',
		]);
	});

	it('reconnects when heartbeats stop arriving', async function() {
		anyList._heartbeatInterval = 50;
		onConnection = () => {}; // Never answers.

		anyList._setupWebSocket();
		await waitFor(() => connections.length === 2);
	});

	it('stays connected while heartbeats arrive', async function() {
		anyList._heartbeatInterval = 50;
		onConnection = socket => socket.on('message', data => socket.send(data));

		anyList._setupWebSocket();
		await new Promise(resolve => setTimeout(resolve, 400));
		expect(connections).to.have.length(1);
		expect(anyList._webSocketOpen).to.equal(true);
	});

	it('syncs once for the first reads after login', async function() {
		onConnection = socket => socket.on('message', data => socket.send(data));
		anyList.userDataFile = null;

		await anyList.login();
		await anyList.getLists();
		await new Promise(resolve => setTimeout(resolve, 200));
		await anyList.getLists();
		expect(userDataRequests).to.equal(1);
	});
});
