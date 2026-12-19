const { expect } = require('chai');
const AnyList = require('../lib/index');

// Unit test: no network. Drives the websocket message handler directly.
describe('websocket refresh-shopping-lists message', function() {
	let c;
	let requests;

	beforeEach(function() {
		c = new AnyList({ email: 'test@example.com', password: 'x', credentialsFile: null, userDataFile: null });
		requests = 0;
		c.client = {
			async post() {
				requests++;
				throw new Error('Response code 429 (Too Many Requests)');
			},
		};
		c._userDataStale = false;
	});

	it('marks the copy stale and downloads nothing', async function() {
		await c._onWebSocketMessage('refresh-shopping-lists');

		expect(c._userDataStale).to.equal(true);
		expect(requests).to.equal(0);
	});

	it('ignores other messages', async function() {
		await c._onWebSocketMessage('--heartbeat--');

		expect(c._userDataStale).to.equal(false);
		expect(requests).to.equal(0);
	});
});
