// In-memory mirror of the account, kept current by merging the partial
// responses data/user-data/get returns when the request carries the
// timestamps of what this client already has.
//
// Ported from aioanylist (MIT): src/aioanylist/state.py. toJSON and
// fromJSON are not from it.
// https://github.com/BookCatKid/aioanylist

const {Buffer} = require('buffer');
const {Long} = require('protobufjs');

// The protobuf type of each field's values, for saving the state to disk.
const MESSAGE_INDEXES = {
	shoppingLists: 'ShoppingList',
	listFolders: 'PBListFolder',
	recipes: 'PBRecipe',
	recipeCollections: 'PBRecipeCollection',
	mealPlanEvents: 'PBCalendarEvent',
	mealPlanLabels: 'PBCalendarLabel',
	mealPlanTemplates: 'PBMealPlanTemplate',
	mealPlanTemplateEvents: 'PBCalendarEvent',
	mealPlanTemplateGroups: 'PBMealPlanTemplateGroup',
	categorizedItems: 'ListItem',
	userCategories: 'PBUserCategory',
	categoryGroupings: 'PBCategoryGrouping',
	listSettings: 'PBListSettings',
	starterListSettings: 'PBListSettings',
	starterLists: 'StarterList',
	recentItemLists: 'StarterList',
	favoriteItemLists: 'StarterList',
};
// Indexes per list: listId -> (id -> value).
const LIST_INDEXES = {
	listStores: 'PBStore',
	listStoreFilters: 'PBStoreFilter',
	listCategoryGroups: 'PBListCategoryGroup',
	listCategories: 'PBListCategory',
	listCategorizationRules: 'PBListCategorizationRule',
};
const MESSAGES = {mobileAppSettings: 'PBMobileAppSettings'};
const UINT64S = new Set(['mealPlanLogicalTimestamp']);

function mergeIndex(index, values, deletedIds = []) {
	for (const id of deletedIds) {
		index.delete(id);
	}

	for (const value of values) {
		if (value.identifier) {
			index.set(value.identifier, value);
		}
	}
}

function listIndex(container, listId) {
	if (!container.has(listId)) {
		container.set(listId, new Map());
	}

	return container.get(listId);
}

class UserDataState {
	constructor() {
		this.shoppingLists = new Map();
		this.orderedShoppingListIds = [];
		// Per list: id -> value.
		this.listStores = new Map();
		this.listStoreFilters = new Map();
		this.listCategoryGroups = new Map();
		this.listCategories = new Map();
		this.listCategorizationRules = new Map();

		this.listFolders = new Map();
		this.rootFolderId = null;
		this.listDataId = null;

		this.recipes = new Map();
		this.recipeCollections = new Map();
		this.recipeCollectionIds = [];
		this.recipeDataId = null;
		this.recipeTimestamp = 0;

		this.mealPlanCalendarId = null;
		this.mealPlanLogicalTimestamp = 0;
		this.mealPlanResponseVersion = 0;
		this.mealPlanEvents = new Map();
		this.mealPlanLabels = new Map();
		this.mealPlanTemplates = new Map();
		this.mealPlanTemplateEvents = new Map();
		this.mealPlanTemplateGroups = new Map();

		this.categorizedItems = new Map();
		this.categorizedItemsTimestamp = 0;
		this.categorizedItemsLoaded = false;

		this.userCategories = new Map();
		this.categoryGroupings = new Map();
		this.userCategoriesTimestamp = 0;
		this.userCategoryDataId = null;

		this.listSettings = new Map();
		this.listSettingsTimestamp = 0;
		this.listSettingsLoaded = false;
		this.starterListSettings = new Map();
		this.starterListSettingsTimestamp = 0;
		this.starterListSettingsLoaded = false;

		this.starterLists = new Map();
		this.recentItemLists = new Map();
		this.favoriteItemLists = new Map();
		this.orderedStarterListIds = [];
		this.orderedStarterListIdsTimestamp = 0;
		this.orderedStarterListIdsLoaded = false;

		this.mobileAppSettings = null;
		this.loadedOnce = false;
	}

	_dropListLocalState(listId) {
		this.listStores.delete(listId);
		this.listStoreFilters.delete(listId);
		this.listCategoryGroups.delete(listId);
		this.listCategories.delete(listId);
		this.listCategorizationRules.delete(listId);
	}

	applyListResponse(detail) {
		const {listId} = detail;
		if (!listId) {
			return;
		}

		const shoppingList = this.shoppingLists.get(listId);
		if (shoppingList) {
			shoppingList.logicalClockTime = detail.logicalTimestamp ?? 0;
		}

		const stores = listIndex(this.listStores, listId);
		const filters = listIndex(this.listStoreFilters, listId);
		const groups = listIndex(this.listCategoryGroups, listId);
		const categories = listIndex(this.listCategories, listId);
		const rules = listIndex(this.listCategorizationRules, listId);

		if (detail.isFullSync) {
			for (const index of [stores, filters, groups, categories, rules]) {
				index.clear();
			}
		}

		mergeIndex(stores, detail.stores, detail.deletedStoreIds);
		mergeIndex(filters, detail.storeFilters, detail.deletedStoreFilterIds);

		// Deleting a category group also deletes its categories.
		const deletedGroupIds = new Set(detail.deletedCategoryGroupIds);
		for (const groupId of deletedGroupIds) {
			groups.delete(groupId);
		}

		for (const [categoryId, category] of categories) {
			if (deletedGroupIds.has(category.categoryGroupId)) {
				categories.delete(categoryId);
			}
		}

		for (const groupResponse of detail.categoryGroupResponses) {
			for (const categoryId of groupResponse.deletedCategoryIds) {
				categories.delete(categoryId);
			}

			const group = groupResponse.categoryGroup;
			if (!group) {
				continue;
			}

			mergeIndex(categories, group.categories);
			if (group.identifier) {
				groups.set(group.identifier, {...group, categories: []});
			}
		}

		mergeIndex(rules, detail.categorizationRules, detail.deletedCategorizationRuleIds);
	}

	applyShoppingLists(response) {
		for (const listId of response.unknownIds) {
			this.shoppingLists.delete(listId);
			this._dropListLocalState(listId);
		}

		mergeIndex(this.shoppingLists, response.newLists);
		// A modified list replaces one we have; it never adds one we don't.
		for (const value of response.modifiedLists) {
			if (value.identifier && this.shoppingLists.has(value.identifier)) {
				this.shoppingLists.set(value.identifier, value);
			}
		}

		this.orderedShoppingListIds = [...response.orderedIds];
		for (const detail of response.listResponses) {
			this.applyListResponse(detail);
		}
	}

	applyListFolders(response) {
		// A response without both identities is malformed; applying it could clear good state.
		if (!response.listDataId || !response.rootFolderId) {
			return;
		}

		this.listDataId = response.listDataId;
		this.rootFolderId = response.rootFolderId;
		if (response.includesAllFolders) {
			this.listFolders.clear();
		}

		mergeIndex(this.listFolders, response.listFolders, response.deletedFolderIds);
	}

	applyRecipes(response) {
		if (!response.recipeDataId) {
			return;
		}

		this.recipeDataId = response.recipeDataId;
		this.recipeTimestamp = response.timestamp || 0;

		mergeIndex(this.recipes, response.recipes);
		mergeIndex(this.recipeCollections, response.recipeCollections);

		if (response.includesRecipeCollectionIds) {
			this.recipeCollectionIds = [...response.recipeCollectionIds];
			const allowed = new Set(this.recipeCollectionIds);
			for (const id of this.recipeCollections.keys()) {
				if (!allowed.has(id)) {
					this.recipeCollections.delete(id);
				}
			}
		}

		// The allRecipesCollection lists every recipe; anything else was deleted.
		if (response.allRecipesCollection) {
			const allowed = new Set(response.allRecipesCollection.recipeIds);
			for (const id of this.recipes.keys()) {
				if (!allowed.has(id)) {
					this.recipes.delete(id);
				}
			}

			for (const collection of this.recipeCollections.values()) {
				collection.recipeIds = collection.recipeIds.filter(id => allowed.has(id));
			}
		}
	}

	applyMealPlan(response) {
		const {calendarId} = response;
		if (!calendarId) {
			return;
		}

		const supportedVersion = 1;
		const responseVersion = response.responseVersion || 0;
		if (responseVersion < supportedVersion) {
			return;
		}

		const full = Boolean(response.isFullSync);
		// A delta for another calendar would corrupt this one.
		if (this.mealPlanCalendarId && this.mealPlanCalendarId !== calendarId && !full) {
			return;
		}

		this.mealPlanCalendarId = calendarId;
		this.mealPlanLogicalTimestamp = response.logicalTimestamp ?? 0;
		this.mealPlanResponseVersion = Math.min(responseVersion, supportedVersion);

		const deltas = [
			[this.mealPlanEvents, response.events, response.deletedEventIds],
			[this.mealPlanLabels, response.labels, response.deletedLabelIds],
			[this.mealPlanTemplates, response.templates, response.deletedTemplateIds],
			[this.mealPlanTemplateEvents, response.templateEvents, response.deletedTemplateEventIds],
			[this.mealPlanTemplateGroups, response.templateGroups, response.deletedTemplateGroupIds],
		];
		for (const [index, values, deletedIds] of deltas) {
			if (full) {
				index.clear();
			}

			mergeIndex(index, values, deletedIds);
		}
	}

	applyCategorizedItems(response) {
		if (response.timestamp) {
			this.categorizedItemsTimestamp = response.timestamp.timestamp;
			// The official client sends this timestamp only once it has an identifier.
			this.categorizedItemsLoaded = Boolean(response.timestamp.identifier);
			if (response.timestamp.identifier === 'all') {
				this.categorizedItems.clear();
			}
		}

		for (const value of response.categorizedItems) {
			if (value.name) {
				value.name = value.name.toLowerCase();
			}
		}

		mergeIndex(this.categorizedItems, response.categorizedItems);
	}

	applyUserCategories(response) {
		this.userCategoryDataId = response.identifier;
		this.userCategoriesTimestamp = response.timestamp || 0;
		if (response.identifier === 'all') {
			this.userCategories.clear();
			this.categoryGroupings.clear();
		}

		mergeIndex(this.userCategories, response.categories);
		mergeIndex(this.categoryGroupings, response.groupings);
	}

	applyListSettings(response, starter) {
		const target = starter ? this.starterListSettings : this.listSettings;
		if (response.timestamp) {
			if (starter) {
				this.starterListSettingsTimestamp = response.timestamp.timestamp;
				this.starterListSettingsLoaded = true;
			} else {
				this.listSettingsTimestamp = response.timestamp.timestamp;
				this.listSettingsLoaded = true;
			}

			if (response.timestamp.identifier === 'all') {
				// An empty full response keeps the account-wide default (key '').
				const existingDefault = response.settings.length === 0 ? target.get('') : undefined;
				target.clear();
				if (existingDefault) {
					target.set('', existingDefault);
				}
			}
		}

		// Settings are keyed by listId; the account-wide default has none.
		for (const value of response.settings) {
			target.set(value.listId || '', value);
		}
	}

	_applyStarterBatch(target, batch) {
		if (batch.includesAllLists) {
			target.clear();
		}

		for (const id of batch.unknownListIds) {
			target.delete(id);
		}

		for (const item of batch.listResponses) {
			if (item.starterList) {
				target.set(item.starterList.identifier, item.starterList);
			}
		}
	}

	applyStarterLists(response) {
		if (response.userListsResponse) {
			this._applyStarterBatch(this.starterLists, response.userListsResponse);
		}

		if (response.recentItemListsResponse) {
			this._applyStarterBatch(this.recentItemLists, response.recentItemListsResponse);
		}

		if (response.favoriteItemListsResponse) {
			this._applyStarterBatch(this.favoriteItemLists, response.favoriteItemListsResponse);
		}
	}

	applyOrderedStarterIds(response) {
		this.orderedStarterListIds = [...response.identifiers];
		if (response.timestamp !== null) {
			this.orderedStarterListIdsTimestamp = response.timestamp;
			this.orderedStarterListIdsLoaded = true;
		}
	}

	applyUserData(response) {
		if (response.mobileAppSettingsResponse) {
			this.mobileAppSettings = response.mobileAppSettingsResponse;
		}

		if (response.shoppingListsResponse) {
			this.applyShoppingLists(response.shoppingListsResponse);
		}

		if (response.listFoldersResponse) {
			this.applyListFolders(response.listFoldersResponse);
		}

		if (response.recipeDataResponse) {
			this.applyRecipes(response.recipeDataResponse);
		}

		if (response.mealPlanningCalendarResponse) {
			this.applyMealPlan(response.mealPlanningCalendarResponse);
		}

		if (response.userCategoriesResponse) {
			this.applyUserCategories(response.userCategoriesResponse);
		}

		if (response.categorizedItemsResponse) {
			this.applyCategorizedItems(response.categorizedItemsResponse);
		}

		if (response.listSettingsResponse) {
			this.applyListSettings(response.listSettingsResponse, false);
		}

		if (response.starterListSettingsResponse) {
			this.applyListSettings(response.starterListSettingsResponse, true);
		}

		if (response.starterListsResponse) {
			this.applyStarterLists(response.starterListsResponse);
		}

		if (response.orderedStarterListIdsResponse) {
			this.applyOrderedStarterIds(response.orderedStarterListIdsResponse);
		}

		this.loadedOnce = true;
	}

	/**
	 * What this client has, as PBUserDataClientTimestamps fields. The
	 * identifiers are the constants the official web client sends.
	 * @param {string} userId the account's user id
	 * @return {object} timestamps
	 */
	userDataTimestamps(userId) {
		const timestamps = values => ({
			timestamps: [...values].map(({identifier, timestamp}) => ({identifier, timestamp})),
		});
		const out = {
			shoppingListTimestamps: timestamps(this.shoppingLists.values()),
			shoppingListLogicalTimestamps: {
				timestamps: [...this.shoppingLists.values()].map(list => ({
					identifier: `ALShoppingListLogicalTimestampID-${list.identifier}`,
					description: list.identifier,
					logicalTimestamp: list.logicalClockTime,
				})),
			},
			listFolderTimestamps: {
				rootFolderId: this.rootFolderId,
				folderTimestamps: [...this.listFolders.values()].map(({identifier, timestamp}) => ({identifier, timestamp})),
			},
			starterListTimestamps: timestamps(this.starterLists.values()),
			recentItemTimestamps: timestamps(this.recentItemLists.values()),
			favoriteItemTimestamps: timestamps(this.favoriteItemLists.values()),
		};

		if (this.recipeDataId) {
			out.userRecipeDataTimestamp = {identifier: this.recipeDataId, timestamp: this.recipeTimestamp};
		}

		if (this.mealPlanCalendarId) {
			out.mealPlanningCalendarTimestamp = {
				identifier: this.mealPlanCalendarId,
				logicalTimestamp: this.mealPlanLogicalTimestamp,
			};
		}

		if (this.userCategoryDataId) {
			// The official client leaves the identifier out here.
			out.userCategoriesTimestamp = {timestamp: this.userCategoriesTimestamp};
		}

		if (this.categorizedItemsLoaded) {
			out.categorizedItemsTimestamp = {identifier: 'last-categorized-item-timestamp', timestamp: this.categorizedItemsTimestamp};
		}

		if (this.listSettingsLoaded) {
			out.listSettingsTimestamp = {identifier: 'list-settings-timestamp', timestamp: this.listSettingsTimestamp};
		}

		if (this.starterListSettingsLoaded) {
			out.starterListSettingsTimestamp = {identifier: 'list-settings-timestamp', timestamp: this.starterListSettingsTimestamp};
		}

		if (this.orderedStarterListIdsLoaded && userId) {
			out.orderedStarterListIdsTimestamp = {identifier: userId, timestamp: this.orderedStarterListIdsTimestamp};
		}

		if (this.mobileAppSettings) {
			out.mobileAppSettingsTimestamp = {identifier: 'mobile-app-settings-timestamp', timestamp: this.mobileAppSettings.timestamp};
		}

		return out;
	}

	/**
	 * The state as JSON-safe data, each message in protobuf bytes (base64).
	 * @param {object} pb the built protobuf definitions
	 * @return {object} saved state
	 */
	toJSON(pb) {
		const encode = (type, value) => new pb[type](value).toBuffer().toString('base64');
		const encodeIndex = (type, index) => [...index].map(([id, value]) => [id, encode(type, value)]);
		const out = {};
		for (const [key, value] of Object.entries(this)) {
			if (key in MESSAGE_INDEXES) {
				out[key] = encodeIndex(MESSAGE_INDEXES[key], value);
			} else if (key in LIST_INDEXES) {
				out[key] = [...value].map(([listId, index]) => [listId, encodeIndex(LIST_INDEXES[key], index)]);
			} else if (key in MESSAGES) {
				out[key] = value && encode(MESSAGES[key], value);
			} else if (UINT64S.has(key)) {
				out[key] = String(value);
			} else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
				throw new Error(`UserDataState.${key} has no saved form`);
			} else {
				out[key] = value;
			}
		}

		return out;
	}

	static fromJSON(pb, saved) {
		const decode = (type, value) => pb[type].decode(Buffer.from(value, 'base64'));
		const decodeIndex = (type, entries) => new Map(entries.map(([id, value]) => [id, decode(type, value)]));
		const state = new UserDataState();
		for (const key of Object.keys(state)) {
			const value = saved[key];
			if (key in MESSAGE_INDEXES) {
				state[key] = decodeIndex(MESSAGE_INDEXES[key], value);
			} else if (key in LIST_INDEXES) {
				state[key] = new Map(value.map(([listId, entries]) => [listId, decodeIndex(LIST_INDEXES[key], entries)]));
			} else if (key in MESSAGES) {
				state[key] = value && decode(MESSAGES[key], value);
			} else if (UINT64S.has(key)) {
				state[key] = Long.fromString(value, true);
			} else {
				state[key] = value;
			}
		}

		return state;
	}

	userDataClientInfo() {
		return {
			mealPlanningCalendarClientInfo: {
				supportedResponseVersion: 1,
				processedResponseVersion: this.mealPlanResponseVersion,
			},
		};
	}
}

module.exports = UserDataState;
