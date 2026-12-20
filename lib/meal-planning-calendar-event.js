const FormData = require('form-data');
const uuid = require('./uuid');

/// <reference path="./meal-planning-calendar-label.js" />
/// <reference path="./recipe.js" />

function formatLocalDate(date) {
	return [
		date.getFullYear(),
		String(date.getMonth() + 1).padStart(2, '0'),
		String(date.getDate()).padStart(2, '0'),
	].join('-');
}

/**
 * The instant for AnyList's YYYY-MM-DD date that is that day both in local
 * time and in UTC: the middle of the hours the two days share, 12 - offset/2
 * UTC. `new Date(date)` is UTC midnight, the day before in local time west of
 * UTC; local noon is the day before in UTC east of UTC+12.
 * @param {string} date
 * @return {Date}
 */
function calendarDay(date) {
	const [year, month, day] = date.split('-').map(Number);
	const offsetHours = -new Date(year, month - 1, day, 12).getTimezoneOffset() / 60;
	return new Date(Date.UTC(year, month - 1, day, 12 - (offsetHours / 2)));
}

/**
 * Meal Planning Calendar Event class.
 * @class
 *
 * @param {object} event event
 * @param {object[]} labels labels
 * @param {object} context context
 *
 * @property {string} identifier
 * @property {string} calendarId
 * @property {Date} date
 * @property {string=} details
 * @property {string=} labelId
 * @property {MealPlanningCalendarEventLabel=} label
 * @property {number=} logicalTimestamp
 * @property {number=} orderAddedSortIndex
 * @property {string=} recipeId
 * @property {Recipe=} recipe
 * @property {number=} recipeScaleFactor
 * @property {string=} title
 */
class MealPlanningCalendarEvent {
	/**
   * @hideconstructor
   */
	constructor(event, context) {
		const {client, protobuf, uid, calendarId} = context;

		this.identifier = event.identifier || uuid();
		if (typeof event.date === 'string') {
			// AnyList sends a bare day; a caller may pass a full timestamp.
			this.date = /^\d{4}-\d{2}-\d{2}$/.test(event.date) ? calendarDay(event.date) : new Date(event.date);
		} else {
			this.date = event.date || new Date();
		}

		this.details = event.details;
		this.labelId = event.labelId;
		this.logicalTimestamp = event.logicalTimestamp;
		this.orderAddedSortIndex = event.orderAddedSortIndex;
		this.recipeId = event.recipeId;
		this.recipeScaleFactor = event.recipeScaleFactor;
		this.title = event.title;
		this.recipe = null;
		this.label = null;

		this._client = client;
		this._protobuf = protobuf;
		this._uid = uid;
		this._isNew = !event.identifier;
		this._calendarId = calendarId;
		this._anyList = context;
	}

	toJSON() {
		return {
			identifier: this.identifier,
			logicalTimestamp: this.logicalTimestamp,
			calendarId: this._calendarId,
			date: this.date,
			title: this.title,
			details: this.details,
			recipeId: this.recipeId,
			labelId: this.labelId,
			orderAddedSortIndex: this.orderAddedSortIndex,
			labelSortIndex: this.labelSortIndex,
			recipeScaleFactor: this.recipeScaleFactor,
		};
	}

	_encode() {
		return new this._protobuf.PBCalendarEvent({
			identifier: this.identifier,
			logicalTimestamp: this.logicalTimestamp,
			calendarId: this._calendarId,
			date: formatLocalDate(this.date), // Only date, no time
			title: this.title,
			details: this.details,
			recipeId: this.recipeId,
			labelId: this.labelId,
			orderAddedSortIndex: this.orderAddedSortIndex,
			labelSortIndex: this.labelSortIndex,
			recipeScaleFactor: this.recipeScaleFactor,
		});
	}

	/**
	 * Perform a recipe operation.
	 * @private
	 * @param {string} handlerId - Handler ID for the operation
	 * @returns {Promise} - Promise representing the operation result
	 */
	async performOperation(handlerId) {
		const ops = new this._protobuf.PBCalendarOperationList();
		const op = new this._protobuf.PBCalendarOperation();

		op.setMetadata({
			operationId: uuid(),
			handlerId,
			userId: this._uid,
		});

		op.setCalendarId(this._calendarId);
		op.setUpdatedEvent(this._encode());
		ops.setOperations([op]);

		const form = new FormData();

		form.append('operations', ops.toBuffer());
		await this._client.post('data/meal-planning-calendar/update', {
			body: form,
		});
	}

	/**
	 * Save local changes to the calendar event to AnyList's API.
	 * @return {Promise}
	 */
	async save() {
		const operation = this._isNew ? 'new-event' : 'set-event-details';
		await this.performOperation(operation);

		if (this._anyList.mealPlanningCalendarEvents) {
			const index = this._anyList.mealPlanningCalendarEvents.findIndex(event => event.identifier === this.identifier);
			if (index === -1) {
				this._anyList.mealPlanningCalendarEvents.push(this);
			} else {
				this._anyList.mealPlanningCalendarEvents[index] = this;
			}
		}

		this._isNew = false;
	}

	/**
	 * Delete this event from the calendar via AnyList's API.
	 * @return {Promise}
	 */
	async delete() {
		await this.performOperation('delete-event');

		if (this._anyList.mealPlanningCalendarEvents) {
			const index = this._anyList.mealPlanningCalendarEvents.findIndex(event => event.identifier === this.identifier);
			if (index > -1) {
				this._anyList.mealPlanningCalendarEvents.splice(index, 1);
			}
		}
	}
}

module.exports = MealPlanningCalendarEvent;
