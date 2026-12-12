const { expect } = require('chai');
const AnyList = require('../lib/index');

// Unit test: no network. Drives the websocket message handler directly.
describe('websocket refresh-shopping-lists message', function() {
	function client() {
		return new AnyList({ email: 'test@example.com', password: 'x', credentialsFile: null });
	}

	it('emits lists-update with the refreshed lists', async function() {
		const c = client();
		c.getLists = async () => ['list'];
		let emitted;
		c.on('lists-update', lists => { emitted = lists; });

		await c._onWebSocketMessage('refresh-shopping-lists');

		expect(emitted).to.deep.equal(['list']);
	});

	it('does not reject when the refresh fails (e.g. 429)', async function() {
		const c = client();
		c.getLists = async () => { throw new Error('Response code 429 (Too Many Requests)'); };
		let emitted = false;
		c.on('lists-update', () => { emitted = true; });

		await c._onWebSocketMessage('refresh-shopping-lists');

		expect(emitted).to.equal(false);
	});

	it('ignores other messages', async function() {
		const c = client();
		c.getLists = async () => { throw new Error('should not be called'); };

		await c._onWebSocketMessage('--heartbeat--');
	});
});
