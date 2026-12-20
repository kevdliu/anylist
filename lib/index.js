const EventEmitter = require('events');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {Buffer} = require('buffer');
const got = require('got');
const WebSocket = require('reconnecting-websocket');
const WS = require('ws');
const protobuf = require('protobufjs');
const FormData = require('form-data');
const definitions = require('./definitions.json');
const List = require('./list');
const Item = require('./item');
const uuid = require('./uuid');
const Recipe = require('./recipe');
const RecipeCollection = require('./recipe-collection');
const MealPlanningCalendarEvent = require('./meal-planning-calendar-event');
const MealPlanningCalendarEventLabel = require('./meal-planning-calendar-label');
const UserDataState = require('./user-data-state');

const CREDENTIALS_KEY_CLIENT_ID = 'clientId';
const CREDENTIALS_KEY_ACCESS_TOKEN = 'accessToken';
const CREDENTIALS_KEY_REFRESH_TOKEN = 'refreshToken';
const HEARTBEAT_INTERVAL = 5000; // The web app heartbeats every 5 seconds.
const WEBSOCKET_OPEN_TIMEOUT = 10_000;

// Any /data/ request except the sync is a write.
function isWrite(url) {
	return url.pathname.startsWith('/data/') && url.pathname !== '/data/user-data/get';
}

function decodeJwtSubject(token) {
	if (!token || typeof token !== 'string') {
		return null;
	}

	const parts = token.split('.');
	if (parts.length < 2) {
		return null;
	}

	try {
		const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
		return typeof payload.sub === 'string' ? payload.sub : null;
	} catch {
		return null;
	}
}

/**
 * AnyList class. There should be one
 * instance per account.
 * @class
 * @param {object} options account options
 * @param {string} options.email email
 * @param {string} options.password password
 * @param {string} options.credentialsFile file path for credentials storage file
 * @param {string} options.userDataFile file path for the saved copy of the account; null to keep it in memory only
 *
 * @property {List[]} lists
 * @property {Object.<string, Item[]>} recentItems
 * @property {List[]} favoriteItems
 * @property {Recipe[]} recipes
 */
class AnyList extends EventEmitter {
	constructor({
		email,
		password,
		credentialsFile = path.join(os.homedir(), '.anylist_credentials'),
		userDataFile = path.join(os.homedir(), '.anylist_user_data.json'),
	}) {
		super();

		this.email = email;
		this.password = password;
		this.credentialsFile = credentialsFile;
		this.userDataFile = userDataFile;

		this.authClient = got.extend({
			headers: {
				'X-AnyLeaf-API-Version': '3',
			},
			prefixUrl: 'https://www.anylist.com',
			followRedirect: false,
			// As aioanylist: a request AnyList never answers fails instead of hanging.
			timeout: 30_000,
			hooks: {
				init: [
					options => {
						// A form is a stream, and a retry after a 401 can't resend a
						// consumed stream: the request then never finishes. A buffer can.
						if (options.body instanceof FormData) {
							options.headers = {...options.headers, ...options.body.getHeaders()};
							options.body = options.body.getBuffer();
						}
					},
				],
				afterResponse: [
					// Every call to AnyList, a retry after a 401 included.
					response => {
						const {options} = response.request;
						console.error(`[anylist] ${options.method} ${options.url.pathname} → ${response.statusCode} sent:${options.body?.length ?? 0}B received:${response.rawBody.length}B (${response.timings.phases.total}ms)`);
						return response;
					},
				],
				beforeError: [
					error => {
						const {response} = error;
						if (response && response.request) {
							const url = response.request.options.url.href;
							console.error(`Endpoint ${url} returned uncaught status code ${response.statusCode}`);
						}
						return error;
					},
				],
			},
		});

		this.client = this.authClient.extend({
			mutableDefaults: true,
			hooks: {
				beforeRequest: [
					options => {
						options.headers = {
							'X-AnyLeaf-Client-Identifier': this.clientId,
							authorization: `Bearer ${this.accessToken}`,
							...options.headers,
						};

						if (options.url.pathname.startsWith('/data/')) {
							options.responseType = 'buffer';
						}

						if (isWrite(options.url)) {
							this._userDataStale = true;
						}
					},
				],
				afterResponse: [
					async (response, retryWithMergedOptions) => {
						if (response.statusCode !== 401) {
							return response;
						}

						const url = response.request.options.url.href;
						console.error(`Endpoint ${url} returned status code 401, refreshing access token before retrying`);

						// Concurrent 401s share one refresh: AnyList rotates the refresh token.
						if (response.request.options.headers.authorization === `Bearer ${this.accessToken}`) {
							await this._refreshTokens();
						}

						return retryWithMergedOptions({
							headers: {
								authorization: `Bearer ${this.accessToken}`,
							},
						});
					},
					// After the 401 retry, so it sees the final response.
					response => {
						// A sync that started before this write landed missed it.
						if (isWrite(response.request.options.url)) {
							this._userDataStale = true;
						}

						return response;
					},
				],
			},
		});

		this.protobuf = protobuf.newBuilder({}).import(definitions).build('pcov.proto');

		this.lists = [];
		this.favoriteItems = [];
		this.recentItems = {};
		// Unloaded until the first getRecipes() or getMealPlanningCalendarEvents(),
		// like recipeCollections and mealPlanningCalendarEvents. An empty array
		// here would read as a warm cache and getRecipes() would return it.
		this.recipes = null;
		this.recipeDataId = null;
		this._userData = new UserDataState();
		this._userDataRequest = null;
		this._userDataStale = false;
		this._webSocketOpen = false;
		this._tokenRefresh = null;
		this._webSocketUrl = 'wss://www.anylist.com/data/add-user-listener';
		this._heartbeatInterval = HEARTBEAT_INTERVAL;
		this.calendarId = null;
	}

	/**
   * Log into the AnyList account provided
   * in the constructor.
   */
	async login(connectWebSocket = true) {
		await this._loadCredentials();
		this.clientId = await this._getClientId();

		if (!this.accessToken || !this.refreshToken) {
			console.error('No saved tokens found, fetching new tokens using credentials');
			await this._fetchTokens();
		}

		this.uid = decodeJwtSubject(this.accessToken);
		await this._loadUserData();

		if (connectWebSocket) {
			this._setupWebSocket();
			// The first sync then comes after the socket is open. If it came
			// before, the open would mark the data stale and force a second one.
			await new Promise(resolve => {
				const timer = setTimeout(resolve, WEBSOCKET_OPEN_TIMEOUT);
				const onOpen = () => {
					clearTimeout(timer);
					this.ws.removeEventListener('open', onOpen);
					resolve();
				};

				this.ws.addEventListener('open', onOpen);
			});
		}
	}

	async _fetchTokens() {
		const form = new FormData();
		form.append('email', this.email);
		form.append('password', this.password);

		const result = await this.authClient.post('auth/token', {
			body: form,
		}).json();

		this.accessToken = result.access_token;
		this.refreshToken = result.refresh_token;
		await this._storeCredentials();
	}

	async _refreshTokens() {
		if (!this._tokenRefresh) {
			this._tokenRefresh = this._doRefreshTokens().finally(() => {
				this._tokenRefresh = null;
			});
		}

		return this._tokenRefresh;
	}

	async _doRefreshTokens() {
		const form = new FormData();
		form.append('refresh_token', this.refreshToken);

		try {
			const result = await this.authClient.post('auth/token/refresh', {
				body: form,
			}).json();

			this.accessToken = result.access_token;
			this.refreshToken = result.refresh_token;
			this.uid = decodeJwtSubject(this.accessToken);
			await this._storeCredentials();
		} catch (error) {
			if (!error.response || error.response.statusCode !== 401) {
				throw error;
			}

			console.info('Failed to refresh access token, fetching new tokens using credentials');
			await this._fetchTokens();
		}
	}

	async _getClientId() {
		if (this.clientId) {
			return this.clientId;
		}

		console.error('No saved clientId found, generating new clientId');

		const clientId = uuid();
		this.clientId = clientId;
		await this._storeCredentials();
		return clientId;
	}

	async _loadCredentials() {
		if (!this.credentialsFile) {
			return;
		}

		if (!fs.existsSync(this.credentialsFile)) {
			console.error('Credentials file does not exist, not loading saved credentials');
			return;
		}

		try {
			const encrypted = await fs.promises.readFile(this.credentialsFile);
			const credentials = this._decryptCredentials(encrypted, this.password);
			this.clientId = credentials[CREDENTIALS_KEY_CLIENT_ID];
			this.accessToken = credentials[CREDENTIALS_KEY_ACCESS_TOKEN];
			this.refreshToken = credentials[CREDENTIALS_KEY_REFRESH_TOKEN];
		} catch (error) {
			console.error(`Failed to read stored credentials: ${error.stack}`);
		}
	}

	async _storeCredentials() {
		if (!this.credentialsFile) {
			return;
		}

		const credentials = {
			[CREDENTIALS_KEY_CLIENT_ID]: this.clientId,
			[CREDENTIALS_KEY_ACCESS_TOKEN]: this.accessToken,
			[CREDENTIALS_KEY_REFRESH_TOKEN]: this.refreshToken,
		};
		try {
			const encrypted = this._encryptCredentials(credentials, this.password);
			await fs.promises.writeFile(this.credentialsFile, encrypted);
		} catch (error) {
			console.error(`Failed to write credentials to storage: ${error.stack}`);
		}
	}

	_encryptCredentials(credentials, secret) {
		const plain = JSON.stringify(credentials);
		const key = crypto.createHash('sha256').update(String(secret)).digest('base64').slice(0, 32);
		const iv = crypto.randomBytes(16);
		const cipher = crypto.createCipheriv('aes-256-cbc', Buffer.from(key), iv);
		let encrypted = cipher.update(plain);
		encrypted = Buffer.concat([encrypted, cipher.final()]);
		return JSON.stringify({
			iv: iv.toString('hex'),
			cipher: encrypted.toString('hex'),
		});
	}

	_decryptCredentials(credentials, secret) {
		const encrypted = JSON.parse(credentials);
		const key = crypto.createHash('sha256').update(String(secret)).digest('base64').slice(0, 32);
		const decipher = crypto.createDecipheriv('aes-256-cbc', Buffer.from(key), Buffer.from(encrypted.iv, 'hex'));
		let plain = decipher.update(Buffer.from(encrypted.cipher, 'hex'));
		plain = Buffer.concat([plain, decipher.final()]);
		return JSON.parse(plain.toString());
	}

	_setupWebSocket() {
		// Each account's socket carries its own token and client id, read when it connects.
		const headers = () => ({
			authorization: `Bearer ${this.accessToken}`,
			'x-anyleaf-client-identifier': this.clientId,
			'X-AnyLeaf-API-Version': '3',
		});
		class AuthenticatedWebSocket extends WS {
			constructor(url, protocols) {
				super(url, protocols, {headers: headers()});
			}
		}

		// Retry policy of the official web client (via aioanylist's realtime.py):
		// backoff from 0.5s doubling to 120s, and reconnect after 3 missed heartbeats.
		this.ws = new WebSocket(async () => {
			// A reconnect after a token refresh must carry the new token. A failed
			// refresh is logged where it started; connect with the token there is.
			await this._tokenRefresh?.catch(() => {});
			return this._webSocketUrl;
		}, [], {
			WebSocket: AuthenticatedWebSocket,
			minReconnectionDelay: 500,
			maxReconnectionDelay: 120_000,
			reconnectionDelayGrowFactor: 2,
		});

		let messages = 0;
		let received = 0;
		this.ws.addEventListener('open', () => {
			console.error('[anylist] websocket open');
			messages = 0;
			received = 0;
			this._webSocketOpen = true;
			// Pushes sent while the socket was down are lost.
			this._userDataStale = true;
			this._lastWebSocketMessage = Date.now();
			// Fires again on every reconnect; don't leave the previous heartbeat running.
			clearInterval(this._heartbeatPing);
			this._heartbeatPing = setInterval(() => {
				// No message, not even a heartbeat, for 3 intervals: the socket is dead.
				if (Date.now() - this._lastWebSocketMessage > 3 * this._heartbeatInterval) {
					this._webSocketOpen = false;
					this.ws.reconnect();
					return;
				}

				this.ws.send('--heartbeat--');
			}, this._heartbeatInterval);
		});

		this.ws.addEventListener('close', ({code}) => {
			console.error(`[anylist] websocket closed code:${code} messages:${messages} received:${received}B`);
			this._webSocketOpen = false;
			clearInterval(this._heartbeatPing);
			// AnyList closes with 4010 when the access token expired.
			if (code === 4010) {
				this._refreshTokensForWebSocket();
			}
		});

		this.ws.addEventListener('message', ({data}) => {
			messages++;
			received += Buffer.byteLength(data);
			this._lastWebSocketMessage = Date.now();
			this._onWebSocketMessage(data);
		});

		this.ws.addEventListener('error', error => {
			console.error(`Disconnected from websocket: ${error.message}`);
			// The handshake fails with a 401 when the access token expired.
			if (error.message && error.message.includes('401')) {
				this._refreshTokensForWebSocket();
			}
		});
	}

	_refreshTokensForWebSocket() {
		// The next reconnect waits for this refresh.
		this._refreshTokens().catch(error => {
			console.error(`Failed to refresh tokens for websocket: ${error.message}`);
		});
	}

	/**
	 * AnyList pushes `refresh-<domain>` (refresh-shopping-lists,
	 * refresh-user-recipe-data, refresh-meal-plan-calendar, ...) when anything
	 * in the account changes. Mark the user data stale; the next refresh
	 * downloads it. Downloading here instead sends one full download per push.
	 * @param {string} data websocket message
	 */
	_onWebSocketMessage(data) {
		if (data.startsWith('refresh-')) {
			this._userDataStale = true;
		}
	}

	/**
   * Call when you're ready for your program
   * to exit.
   */
	teardown() {
		clearInterval(this._heartbeatPing);
		if (this.ws !== undefined) {
			this.ws.close();
		}
	}

	/**
   * Load all lists from account into memory.
   * @return {Promise<List[]>} lists
   */
	async getLists(refreshCache = true) {
		await this._getUserData(refreshCache);
		const state = this._userData;
		const values = (index, listId) => [...(index.get(listId) || new Map()).values()];

		this.lists = [...state.shoppingLists.values()].map(list => {
			const result = new List(list, {
				client: this.client,
				protobuf: this.protobuf,
				uid: this.uid,
				stores: values(state.listStores, list.identifier),
			});
			const categories = values(state.listCategories, list.identifier);
			result._setCategoryGroups(values(state.listCategoryGroups, list.identifier).map(group => ({
				categoryGroup: {
					...group,
					categories: categories.filter(c => c.categoryGroupId === group.identifier),
				},
			})));
			return result;
		});

		this.recentItems = {};
		for (const list of state.recentItemLists.values()) {
			this.recentItems[list.listId] = list.items.map(item => new Item(item, this));
		}

		this.favoriteItems = [...state.favoriteItemLists.values()].map(
			list => new List(list, this),
		);

		return this.lists;
	}

	/**
   * Get List instance by ID.
   * @param {string} identifier list ID
   * @return {List} list
   */
	getListById(identifier) {
		return this.lists.find(l => l.identifier === identifier);
	}

	/**
   * Get List instance by name.
   * @param {string} name list name
   * @return {List} list
   */
	getListByName(name) {
		return this.lists.find(l => l.name === name);
	}

	/**
	* Get favorite items for a list.
	* @param {string} identifier list identifier
	* @return {List} favorites items array
	*/
	getFavoriteItemsByListId(identifier) {
		return this.favoriteItems.find(l => l.parentId === identifier);
	}

	/**
   * Load all meal planning calendar events from account into memory.
   * @return {Promise<MealPlanningCalendarEvent[]>} events
   */
	async getMealPlanningCalendarEvents(refreshCache = false) {
		if (!refreshCache && this.mealPlanningCalendarEvents) {
			return this.mealPlanningCalendarEvents;
		}

		await this._getUserData(refreshCache);
		const state = this._userData;

		this.mealPlanningCalendarEvents = [...state.mealPlanEvents.values()].map(event => new MealPlanningCalendarEvent(event, this));

		// Map and assign labels
		this.mealPlanningCalendarEventLabels = [...state.mealPlanLabels.values()].map(label => new MealPlanningCalendarEventLabel(label));
		for (const event of this.mealPlanningCalendarEvents) {
			event.label = this.mealPlanningCalendarEventLabels.find(label => label.identifier === event.labelId);
		}

		// Map and assign recipies
		this.recipes = [...state.recipes.values()].map(recipe => new Recipe(recipe, this));
		for (const event of this.mealPlanningCalendarEvents) {
			event.recipe = this.recipes.find(recipe => recipe.identifier === event.recipeId);
		}

		return this.mealPlanningCalendarEvents;
	}

	/**
   * Get the recently added items for a list
   * @param {string} listId list ID
   * @return {Item[]} recently added items array
   */
	getRecentItemsByListId(listId) {
		return this.recentItems[listId];
	}

	/**
   * Factory function to create new Items.
   * @param {object} item new item options
   * @return {Item} item
   */
	createItem(item) {
		return new Item(item, this);
	}

	/**
	 * Factory function to create a new MealPlanningCalendarEvent.
	 * @param {object} event new calendar event options.
	 * @return {MealPlanningCalendarEvent} event
	 */
	async createEvent(eventObject) {
		if (!this.calendarId) {
			await this._getUserData();
		}

		return new MealPlanningCalendarEvent(eventObject, this);
	}

	/**
   * Load all recipes from account into memory.
   * @return {Promise<Recipe[]>} recipes
	*/
	async getRecipes(refreshCache = false) {
		if (!refreshCache && this.recipes) {
			return this.recipes;
		}

		await this._getUserData(refreshCache);

		this.recipes = [...this._userData.recipes.values()].map(recipe => new Recipe(recipe, this));
		return this.recipes;
	}

	/**
   * Factory function to create new Recipes.
   * @param {object} recipe new recipe options
   * @return {Recipe} recipe
   */
	async createRecipe(recipe) {
		if (!this.recipeDataId) {
			await this.getRecipes();
		}

		return new Recipe(recipe, this);
	}

	/**
   * Load all recipe collections from account into memory.
   * @return {Promise<RecipeCollection[]>} recipe collections
	*/
	async getRecipeCollections(refreshCache = false) {
		if (!refreshCache && this.recipeCollections) {
			return this.recipeCollections;
		}

		await this._getUserData(refreshCache);

		this.recipeCollections = [...this._userData.recipeCollections.values()].map(
			recipeCollection => new RecipeCollection(recipeCollection, this),
		);
		return this.recipeCollections;
	}

	/**
   * Factory function to create new Recipe Collections.
   * @param {object} recipeCollection new recipe options
   * @return {Promise<RecipeCollection>} recipe collection
   */
	async createRecipeCollection(recipeCollection) {
		if (!this.recipeDataId) {
			await this.getRecipeCollections();
		}

		return new RecipeCollection(recipeCollection, this);
	}

	/**
	 * Bring the mirror of the account up to date. The request carries the
	 * timestamps of what this client has, so AnyList returns only what
	 * changed, or 304 when nothing did (ported from aioanylist's sync.py).
	 *
	 * While the websocket is open, every change (a push from AnyList or a
	 * write from this client) marks the data stale, so a refresh syncs only
	 * after a change. Without the websocket, every refresh syncs.
	 * Concurrent callers share one request.
	 */
	async _getUserData(refreshCache) {
		// A sync in flight may carry a change this refresh must see: the sync
		// cleared the stale mark when it started.
		let needed = !this._userData.loadedOnce
			|| (refreshCache && (this._userDataStale || !this._webSocketOpen || Boolean(this._userDataRequest)));
		while (needed) {
			if (this._userDataRequest) {
				// eslint-disable-next-line no-await-in-loop
				await this._userDataRequest;
				// A request started while waiting is newer; a change during the wait needs another.
				needed = Boolean(this._userDataRequest) || (refreshCache && this._userDataStale);
			} else {
				this._userDataRequest = this._syncUserData().finally(() => {
					this._userDataRequest = null;
				});
				// eslint-disable-next-line no-await-in-loop
				await this._userDataRequest;
				needed = false;
			}
		}
	}

	async _syncUserData() {
		const state = this._userData;
		// Cleared before the request: a change during it marks the data stale again.
		this._userDataStale = false;

		const form = new FormData();
		form.append('client_info', new this.protobuf.PBUserDataClientInfo(state.userDataClientInfo()).toBuffer());
		if (state.loadedOnce) {
			form.append('timestamps', new this.protobuf.PBUserDataClientTimestamps(state.userDataTimestamps(this.uid)).toBuffer());
			console.error('Syncing user data changes');
		} else {
			console.error('Downloading user data');
		}

		try {
			const result = await this.client.post('data/user-data/get', {body: form});
			if (result.statusCode === 304) {
				return;
			}

			const response = this.protobuf.PBUserDataResponse.decode(result.body);
			// Which domains this sync resent, and how big each was.
			const sizes = Object.keys(response)
				.filter(name => response[name]?.toBuffer)
				.map(name => `${name}:${response[name].toBuffer().length}B`);
			console.error(`[anylist] user data received ${sizes.join(' ')}`);
			const lists = response.shoppingListsResponse;
			if (lists) {
				const details = lists.listResponses.map(detail => `${detail.listId.slice(0, 8)}:${detail.isFullSync ? 'full' : 'changes'}:${detail.toBuffer().length}B`);
				console.error(`[anylist] shopping lists new:${lists.newLists.length} modified:${lists.modifiedLists.length} unmodified:${lists.unmodifiedIds.length} ${details.join(' ')}`);
			}
			state.applyUserData(response);
		} catch (error) {
			// What made the data stale is still missing.
			this._userDataStale = true;
			throw error;
		}

		this.calendarId = state.mealPlanCalendarId;
		this.recipeDataId = state.recipeDataId;
		await this._saveUserData();
	}

	/**
	 * Resume from the saved copy of the account, so the first refresh after a
	 * restart syncs what changed instead of downloading everything.
	 */
	async _loadUserData() {
		if (!this.userDataFile || !fs.existsSync(this.userDataFile)) {
			return;
		}

		try {
			const saved = JSON.parse(await fs.promises.readFile(this.userDataFile, 'utf8'));
			if (!this.uid || saved.uid !== this.uid) {
				console.error('Saved user data is for another account, not loading it');
				return;
			}

			this._userData = UserDataState.fromJSON(this.protobuf, saved.state);
			this.calendarId = this._userData.mealPlanCalendarId;
			this.recipeDataId = this._userData.recipeDataId;
			// Whatever changed since it was saved is unknown.
			this._userDataStale = true;
			console.error('Loaded saved user data');
		} catch (error) {
			console.error(`Failed to read saved user data: ${error.message}`);
		}
	}

	async _saveUserData() {
		if (!this.userDataFile || !this.uid) {
			return;
		}

		// Written whole and renamed, so a crash never leaves a partial file.
		const temporary = `${this.userDataFile}.tmp`;
		try {
			const saved = {uid: this.uid, state: this._userData.toJSON(this.protobuf)};
			await fs.promises.writeFile(temporary, JSON.stringify(saved), {mode: 0o600});
			await fs.promises.rename(temporary, this.userDataFile);
		} catch (error) {
			console.error(`Failed to save user data: ${error.message}`);
		}
	}
}

module.exports = AnyList;
