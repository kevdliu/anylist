const { expect } = require('chai');

// Unit test: no network. Swaps reconnecting-websocket for a fake that lets the
// test fire 'open' events, and tracks which heartbeat intervals are still live.
describe('websocket heartbeat', function() {
	const rwsPath = require.resolve('reconnecting-websocket');
	const libPath = require.resolve('../lib/index');
	const realSetInterval = global.setInterval;
	const realClearInterval = global.clearInterval;
	let live;
	let AnyList;

	class FakeWebSocket {
		constructor() {
			this.listeners = {};
		}

		addEventListener(event, fn) {
			(this.listeners[event] = this.listeners[event] || []).push(fn);
		}

		fire(event) {
			for (const fn of this.listeners[event] || []) fn({});
		}

		send() {}

		close() {}
	}

	before(function() {
		require.cache[rwsPath] = { id: rwsPath, filename: rwsPath, loaded: true, exports: FakeWebSocket };
		delete require.cache[libPath];
		AnyList = require('../lib/index');
	});

	after(function() {
		delete require.cache[rwsPath];
		delete require.cache[libPath];
	});

	beforeEach(function() {
		live = new Set();
		global.setInterval = (...args) => {
			const id = realSetInterval(...args);
			live.add(id);
			return id;
		};
		global.clearInterval = id => {
			live.delete(id);
			realClearInterval(id);
		};
	});

	afterEach(function() {
		for (const id of live) realClearInterval(id);
		global.setInterval = realSetInterval;
		global.clearInterval = realClearInterval;
	});

	it('keeps one heartbeat across reconnects and teardown clears it', function() {
		const client = new AnyList({ email: 'test@example.com', password: 'x', credentialsFile: null });
		client._setupWebSocket();

		client.ws.fire('open');
		client.ws.fire('open'); // reconnect
		expect(live.size).to.equal(1);

		client.teardown();
		expect(live.size).to.equal(0);
	});
});
