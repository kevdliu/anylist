const { expect } = require('chai');
const AnyList = require('../lib/index');
const UserDataState = require('../lib/user-data-state');

// Ported from aioanylist (MIT): tests/test_state.py
// Inputs are decoded protobuf messages so absent fields have production shapes.
const pb = new AnyList({ email: 'x', password: 'x' }).protobuf;

function decode(type, fields) {
	return pb[type].decode(new pb[type](fields).toBuffer());
}

// Encodes the timestamps the way the client sends them, then reads them back.
function sentTimestamps(state, userId) {
	return pb.PBUserDataClientTimestamps.decode(new pb.PBUserDataClientTimestamps(state.userDataTimestamps(userId)).toBuffer());
}

describe('user data state', function() {
	it('indexes list settings by list id and clears them on a full refresh', function() {
		const state = new UserDataState();
		state.listSettings.set('stale', decode('PBListSettings', { identifier: 'old', listId: 'stale' }));

		state.applyListSettings(decode('PBListSettingsList', {
			timestamp: { identifier: 'all', timestamp: 7 },
			settings: [{ identifier: 'opaque', listId: 'list-1', shouldHidePrices: true }],
		}));

		expect([...state.listSettings.keys()]).to.have.members(['list-1']);
		expect(state.listSettings.get('list-1').identifier).to.equal('opaque');
		expect(state.listSettingsTimestamp).to.equal(7);
	});

	it('clears categories and categorized items on a full refresh', function() {
		const state = new UserDataState();
		state.userCategories.set('old', decode('PBUserCategory', { identifier: 'old' }));
		state.applyUserCategories(decode('PBUserCategoryData', {
			identifier: 'all',
			timestamp: 5,
			categories: [{ identifier: 'new', name: 'Produce' }],
		}));
		expect([...state.userCategories.keys()]).to.have.members(['new']);

		state.categorizedItems.set('old', decode('ListItem', { identifier: 'old' }));
		state.applyCategorizedItems(decode('PBCategorizedItemsList', {
			timestamp: { identifier: 'all', timestamp: 8 },
			categorizedItems: [{ identifier: 'new', name: 'milk' }],
		}));
		expect([...state.categorizedItems.keys()]).to.have.members(['new']);
	});

	it('includes the incremental domains in the user data timestamps', function() {
		const state = new UserDataState();
		state.shoppingLists.set('l', decode('ShoppingList', { identifier: 'l', timestamp: 2, logicalClockTime: 3 }));
		state.recipeDataId = 'r';
		state.recipeTimestamp = 4;
		state.mealPlanCalendarId = 'c';
		state.mealPlanLogicalTimestamp = 5;
		state.orderedStarterListIdsLoaded = true;
		state.orderedStarterListIdsTimestamp = 6;

		const ts = sentTimestamps(state, 'u');

		expect(ts.shoppingListTimestamps.timestamps[0].identifier).to.equal('l');
		expect(ts.shoppingListLogicalTimestamps.timestamps[0].logicalTimestamp.toNumber()).to.equal(3);
		// The web client keys each list's logical timestamp this way; the server
		// resends the whole list when it gets the bare list id.
		expect(ts.shoppingListLogicalTimestamps.timestamps[0].identifier).to.equal('ALShoppingListLogicalTimestampID-l');
		expect(ts.shoppingListLogicalTimestamps.timestamps[0].description).to.equal('l');
		expect(ts.userRecipeDataTimestamp.timestamp).to.equal(4);
		expect(ts.mealPlanningCalendarTimestamp.logicalTimestamp.toNumber()).to.equal(5);
		expect(ts.orderedStarterListIdsTimestamp.identifier).to.equal('u');
		expect(ts.orderedStarterListIdsTimestamp.timestamp).to.equal(6);
	});

	it('prunes deleted recipes and collections on an incremental recipe response', function() {
		const state = new UserDataState();
		state.recipeDataId = 'rd';
		state.recipeTimestamp = 1;
		state.recipes.set('keep', decode('PBRecipe', { identifier: 'keep' }));
		state.recipes.set('gone', decode('PBRecipe', { identifier: 'gone' }));
		state.recipeCollections.set('keep-c', decode('PBRecipeCollection', { identifier: 'keep-c', recipeIds: ['keep', 'gone'] }));
		state.recipeCollections.set('gone-c', decode('PBRecipeCollection', { identifier: 'gone-c' }));

		state.applyRecipes(decode('PBRecipeDataResponse', {
			recipeDataId: 'rd',
			timestamp: 2,
			includesRecipeCollectionIds: true,
			recipeCollectionIds: ['keep-c'],
			allRecipesCollection: { identifier: 'all', recipeIds: ['keep'] },
		}));

		expect([...state.recipes.keys()]).to.have.members(['keep']);
		expect([...state.recipeCollections.keys()]).to.have.members(['keep-c']);
		expect(state.recipeCollections.get('keep-c').recipeIds).to.deep.equal(['keep']);
		expect(state.recipeTimestamp).to.equal(2);
	});

	it('ignores a recipe response without a recipe data id', function() {
		const state = new UserDataState();
		state.recipeDataId = 'rd';
		state.recipeTimestamp = 4;
		state.recipes.set('keep', decode('PBRecipe', { identifier: 'keep' }));

		state.applyRecipes(decode('PBRecipeDataResponse', {
			timestamp: 99,
			recipes: [{ identifier: 'unexpected' }],
		}));

		expect(state.recipeTimestamp).to.equal(4);
		expect([...state.recipes.keys()]).to.have.members(['keep']);
	});

	it('replaces list-local state and the list clock on a full list response', function() {
		const state = new UserDataState();
		state.shoppingLists.set('list', decode('ShoppingList', { identifier: 'list', logicalClockTime: 1 }));
		state.listStores.set('list', new Map([['stale-store', decode('PBStore', { identifier: 'stale-store', listId: 'list' })]]));
		state.listStoreFilters.set('list', new Map([['stale-filter', decode('PBStoreFilter', { identifier: 'stale-filter', listId: 'list' })]]));
		state.listCategoryGroups.set('list', new Map([['stale-group', decode('PBListCategoryGroup', { identifier: 'stale-group', listId: 'list' })]]));
		state.listCategories.set('list', new Map([['stale-category', decode('PBListCategory', { identifier: 'stale-category', listId: 'list' })]]));
		state.listCategorizationRules.set('list', new Map([['stale-rule', decode('PBListCategorizationRule', { identifier: 'stale-rule', listId: 'list' })]]));

		state.applyListResponse(decode('PBListResponse', {
			listId: 'list',
			isFullSync: true,
			logicalTimestamp: 9,
			stores: [{ identifier: 'store', listId: 'list', name: 'Market' }],
			storeFilters: [{ identifier: 'filter', listId: 'list', name: 'Nearby' }],
			categoryGroupResponses: [{
				categoryGroup: {
					identifier: 'group',
					listId: 'list',
					name: 'Groceries',
					categories: [{ identifier: 'category', categoryGroupId: 'group', listId: 'list', name: 'Produce' }],
				},
			}],
			categorizationRules: [{
				identifier: 'rule',
				listId: 'list',
				categoryGroupId: 'group',
				itemName: 'apple',
				categoryId: 'category',
			}],
		}));

		expect(state.shoppingLists.get('list').logicalClockTime.toNumber()).to.equal(9);
		expect([...state.listStores.get('list').keys()]).to.have.members(['store']);
		expect([...state.listStoreFilters.get('list').keys()]).to.have.members(['filter']);
		expect([...state.listCategoryGroups.get('list').keys()]).to.have.members(['group']);
		expect(state.listCategoryGroups.get('list').get('group').categories).to.deep.equal([]);
		expect([...state.listCategories.get('list').keys()]).to.have.members(['category']);
		expect([...state.listCategorizationRules.get('list').keys()]).to.have.members(['rule']);
	});

	it('deletes group categories and other list-local values on a list response delta', function() {
		const state = new UserDataState();
		state.listStores.set('list', new Map([
			['remove', decode('PBStore', { identifier: 'remove', listId: 'list' })],
			['keep', decode('PBStore', { identifier: 'keep', listId: 'list' })],
		]));
		state.listStoreFilters.set('list', new Map([
			['remove', decode('PBStoreFilter', { identifier: 'remove', listId: 'list' })],
			['keep', decode('PBStoreFilter', { identifier: 'keep', listId: 'list' })],
		]));
		state.listCategoryGroups.set('list', new Map([
			['remove-group', decode('PBListCategoryGroup', { identifier: 'remove-group', listId: 'list' })],
			['keep-group', decode('PBListCategoryGroup', { identifier: 'keep-group', listId: 'list' })],
		]));
		state.listCategories.set('list', new Map([
			['from-removed-group', decode('PBListCategory', { identifier: 'from-removed-group', categoryGroupId: 'remove-group', listId: 'list' })],
			['delete-directly', decode('PBListCategory', { identifier: 'delete-directly', categoryGroupId: 'keep-group', listId: 'list' })],
			['keep', decode('PBListCategory', { identifier: 'keep', categoryGroupId: 'keep-group', listId: 'list' })],
		]));
		state.listCategorizationRules.set('list', new Map([
			['remove', decode('PBListCategorizationRule', { identifier: 'remove', listId: 'list' })],
			['keep', decode('PBListCategorizationRule', { identifier: 'keep', listId: 'list' })],
		]));

		state.applyListResponse(decode('PBListResponse', {
			listId: 'list',
			deletedStoreIds: ['remove'],
			deletedStoreFilterIds: ['remove'],
			deletedCategoryGroupIds: ['remove-group'],
			categoryGroupResponses: [{
				categoryGroup: { identifier: 'keep-group', listId: 'list' },
				deletedCategoryIds: ['delete-directly'],
			}],
			deletedCategorizationRuleIds: ['remove'],
		}));

		expect([...state.listStores.get('list').keys()]).to.have.members(['keep']);
		expect([...state.listStoreFilters.get('list').keys()]).to.have.members(['keep']);
		expect([...state.listCategoryGroups.get('list').keys()]).to.have.members(['keep-group']);
		expect([...state.listCategories.get('list').keys()]).to.have.members(['keep']);
		expect([...state.listCategorizationRules.get('list').keys()]).to.have.members(['keep']);
	});

	it('clears the list order on an empty order and drops an unknown list with its local state', function() {
		const state = new UserDataState();
		state.orderedShoppingListIds = ['old'];
		state.shoppingLists.set('gone', decode('ShoppingList', { identifier: 'gone' }));
		state.listStores.set('gone', new Map([['s', decode('PBStore', { identifier: 's', listId: 'gone' })]]));
		state.listStoreFilters.set('gone', new Map([['f', decode('PBStoreFilter', { identifier: 'f', listId: 'gone' })]]));
		state.listCategoryGroups.set('gone', new Map([['g', decode('PBListCategoryGroup', { identifier: 'g', listId: 'gone' })]]));
		state.listCategories.set('gone', new Map([['c', decode('PBListCategory', { identifier: 'c', listId: 'gone' })]]));
		state.listCategorizationRules.set('gone', new Map([['r', decode('PBListCategorizationRule', { identifier: 'r', listId: 'gone' })]]));

		state.applyShoppingLists(decode('ShoppingListsResponse', { unknownIds: ['gone'] }));

		expect(state.orderedShoppingListIds).to.deep.equal([]);
		expect(state.shoppingLists.has('gone')).to.equal(false);
		expect(state.listStores.has('gone')).to.equal(false);
		expect(state.listStoreFilters.has('gone')).to.equal(false);
		expect(state.listCategoryGroups.has('gone')).to.equal(false);
		expect(state.listCategories.has('gone')).to.equal(false);
		expect(state.listCategorizationRules.has('gone')).to.equal(false);
	});

	it('does not create a list from a modified-list delta', function() {
		const state = new UserDataState();

		state.applyShoppingLists(decode('ShoppingListsResponse', {
			modifiedLists: [{ identifier: 'unknown', name: 'Should not materialize' }],
		}));

		expect(state.shoppingLists.has('unknown')).to.equal(false);
	});

	it('ignores a folder response missing either identity', function() {
		const state = new UserDataState();
		state.listDataId = 'existing-data';
		state.rootFolderId = 'existing-root';
		state.listFolders.set('keep', decode('PBListFolder', { identifier: 'keep', name: 'Keep' }));

		state.applyListFolders(decode('PBListFoldersResponse', {
			listDataId: 'new-data',
			includesAllFolders: true,
			listFolders: [{ identifier: 'bad', name: 'Bad' }],
		}));

		expect(state.listDataId).to.equal('existing-data');
		expect(state.rootFolderId).to.equal('existing-root');
		expect([...state.listFolders.keys()]).to.have.members(['keep']);

		state.applyListFolders(decode('PBListFoldersResponse', {
			rootFolderId: 'new-root',
			includesAllFolders: true,
			listFolders: [{ identifier: 'also-bad', name: 'Also bad' }],
		}));

		expect(state.listDataId).to.equal('existing-data');
		expect(state.rootFolderId).to.equal('existing-root');
		expect([...state.listFolders.keys()]).to.have.members(['keep']);
	});

	it('rejects an old meal plan response version and a delta for another calendar', function() {
		const state = new UserDataState();
		state.mealPlanCalendarId = 'calendar-a';
		state.mealPlanLogicalTimestamp = 4;
		state.mealPlanEvents.set('existing', decode('PBCalendarEvent', { identifier: 'existing', calendarId: 'calendar-a' }));

		state.applyMealPlan(decode('PBCalendarResponse', {
			calendarId: 'calendar-a',
			logicalTimestamp: 99,
			responseVersion: 0,
			isFullSync: true,
			events: [{ identifier: 'bad', calendarId: 'calendar-a' }],
		}));
		expect(state.mealPlanLogicalTimestamp).to.equal(4);
		expect([...state.mealPlanEvents.keys()]).to.have.members(['existing']);

		state.applyMealPlan(decode('PBCalendarResponse', {
			calendarId: 'calendar-b',
			logicalTimestamp: 8,
			responseVersion: 1,
			isFullSync: false,
			events: [{ identifier: 'other', calendarId: 'calendar-b' }],
		}));
		expect(state.mealPlanCalendarId).to.equal('calendar-a');
		expect([...state.mealPlanEvents.keys()]).to.have.members(['existing']);
	});

	it('switches calendar on a full meal plan sync and caps the processed version', function() {
		const state = new UserDataState();
		state.mealPlanCalendarId = 'calendar-a';
		state.mealPlanResponseVersion = 1;
		state.mealPlanEvents.set('old', decode('PBCalendarEvent', { identifier: 'old', calendarId: 'calendar-a' }));

		state.applyMealPlan(decode('PBCalendarResponse', {
			calendarId: 'calendar-b',
			logicalTimestamp: 10,
			responseVersion: 7,
			isFullSync: true,
			events: [{ identifier: 'new', calendarId: 'calendar-b' }],
		}));

		expect(state.mealPlanCalendarId).to.equal('calendar-b');
		expect(state.mealPlanLogicalTimestamp.toNumber()).to.equal(10);
		expect(state.mealPlanResponseVersion).to.equal(1);
		expect([...state.mealPlanEvents.keys()]).to.have.members(['new']);
	});

	it('keeps the default list settings on an empty full refresh but clears per-list values', function() {
		const state = new UserDataState();
		state.listSettings.set('', decode('PBListSettings', { identifier: 'default', userId: 'user' }));
		state.listSettings.set('list', decode('PBListSettings', { identifier: 'specific', userId: 'user', listId: 'list' }));

		state.applyListSettings(decode('PBListSettingsList', {
			timestamp: { identifier: 'all', timestamp: 2 },
		}));

		expect([...state.listSettings.keys()]).to.have.members(['']);
		expect(state.listSettings.get('').identifier).to.equal('default');
		expect(sentTimestamps(state, 'user').listSettingsTimestamp.identifier).to.equal('list-settings-timestamp');
	});

	it('rebuilds the default list settings from a non-empty full refresh', function() {
		const state = new UserDataState();
		state.listSettings.set('', decode('PBListSettings', { identifier: 'old-default', userId: 'user' }));

		state.applyListSettings(decode('PBListSettingsList', {
			timestamp: { identifier: 'all' },
			settings: [
				{ identifier: 'new-default', userId: 'user' },
				{ identifier: 'specific', userId: 'user', listId: 'list' },
			],
		}));

		expect([...state.listSettings.keys()]).to.have.members(['', 'list']);
		expect(state.listSettings.get('').identifier).to.equal('new-default');
	});

	it('sends the official identifiers in the aggregate timestamps', function() {
		const state = new UserDataState();
		state.userCategoryDataId = 'all';
		state.userCategoriesTimestamp = 1;
		state.categorizedItemsLoaded = true;
		state.categorizedItemsTimestamp = 2;
		state.listSettingsLoaded = true;
		state.listSettingsTimestamp = 3;
		state.starterListSettingsLoaded = true;
		state.starterListSettingsTimestamp = 4;
		state.mobileAppSettings = decode('PBMobileAppSettings', { identifier: 'user', timestamp: 5 });

		const timestamps = sentTimestamps(state, 'user');

		expect(timestamps.userCategoriesTimestamp.identifier).to.equal(null);
		expect(timestamps.userCategoriesTimestamp.timestamp).to.equal(1);
		expect(timestamps.categorizedItemsTimestamp.identifier).to.equal('last-categorized-item-timestamp');
		expect(timestamps.listSettingsTimestamp.identifier).to.equal('list-settings-timestamp');
		expect(timestamps.starterListSettingsTimestamp.identifier).to.equal('list-settings-timestamp');
		expect(timestamps.mobileAppSettingsTimestamp.identifier).to.equal('mobile-app-settings-timestamp');
	});

	it('saves and restores every domain', function() {
		const state = new UserDataState();
		state.applyUserData(decode('PBUserDataResponse', {
			shoppingListsResponse: {
				newLists: [{ identifier: 'l', name: 'L', timestamp: 1, items: [{ identifier: 'i', name: 'Milk' }] }],
				orderedIds: ['l'],
				listResponses: [{
					listId: 'l',
					logicalTimestamp: 4,
					stores: [{ identifier: 's', name: 'Store' }],
					storeFilters: [{ identifier: 'f', name: 'Filter' }],
					categoryGroupResponses: [{ categoryGroup: { identifier: 'g', name: 'G', categories: [{ identifier: 'c', name: 'C', categoryGroupId: 'g' }] } }],
					categorizationRules: [{ identifier: 'r', listId: 'l' }],
				}],
			},
			listFoldersResponse: { listDataId: 'd', rootFolderId: 'root', listFolders: [{ identifier: 'folder', timestamp: 2 }] },
			recipeDataResponse: { recipeDataId: 'rd', timestamp: 3, recipes: [{ identifier: 'r1', name: 'Soup' }], recipeCollections: [{ identifier: 'rc', recipeIds: ['r1'] }], includesRecipeCollectionIds: true, recipeCollectionIds: ['rc'] },
			mealPlanningCalendarResponse: { calendarId: 'cal', responseVersion: 1, logicalTimestamp: 9, events: [{ identifier: 'e' }], labels: [{ identifier: 'lab' }], templates: [{ identifier: 't' }], templateEvents: [{ identifier: 'te' }], templateGroups: [{ identifier: 'tg' }] },
			categorizedItemsResponse: { timestamp: { identifier: 'all', timestamp: 5 }, categorizedItems: [{ identifier: 'ci', name: 'eggs' }] },
			userCategoriesResponse: { identifier: 'uc', timestamp: 6, categories: [{ identifier: 'u1' }], groupings: [{ identifier: 'gr' }] },
			listSettingsResponse: { timestamp: { identifier: 'all', timestamp: 7 }, settings: [{ identifier: 'ls', listId: 'l' }] },
			starterListSettingsResponse: { timestamp: { identifier: 'all', timestamp: 8 }, settings: [{ identifier: 'sls', listId: 'sl' }] },
			starterListsResponse: {
				userListsResponse: { listResponses: [{ starterList: { identifier: 'sl', timestamp: 1 } }] },
				recentItemListsResponse: { listResponses: [{ starterList: { identifier: 'recent', timestamp: 1 } }] },
				favoriteItemListsResponse: { listResponses: [{ starterList: { identifier: 'fav', timestamp: 1 } }] },
			},
			orderedStarterListIdsResponse: { identifiers: ['sl'], timestamp: 10 },
			mobileAppSettingsResponse: { identifier: 'm', timestamp: 11 },
		}));

		const saved = JSON.parse(JSON.stringify(state.toJSON(pb)));
		const restored = UserDataState.fromJSON(pb, saved);

		expect(restored.toJSON(pb)).to.deep.equal(saved);
		expect(sentTimestamps(restored, 'u')).to.deep.equal(sentTimestamps(state, 'u'));
		expect(restored.listCategories.get('l').get('c').name).to.equal('C');
		expect(restored.mealPlanLogicalTimestamp.toNumber()).to.equal(9);
		for (const [key, value] of Object.entries(saved)) {
			const empty = value === null || value === 0 || value === '0' || (Array.isArray(value) && value.length === 0);
			if (!['loadedOnce', 'mealPlanResponseVersion'].includes(key)) {
				expect(empty, `${key} was not populated by the test response`).to.equal(false);
			}
		}
	});

	it('refuses to save a field it has no saved form for', function() {
		const state = new UserDataState();
		state.somethingNew = new Map();
		expect(() => state.toJSON(pb)).to.throw('somethingNew');
	});
});
