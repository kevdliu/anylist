.PHONY: test test-integration

# Tests that call the live AnyList API. They read ANYLIST_USERNAME,
# ANYLIST_PASSWORD and ANYLIST_LIST_NAME from the environment or ENV_FILE.
INTEGRATION_TESTS := test/item.test.js test/recipe.test.js test/recipe-collection.test.js test/meal-planning-calendar-event.test.js
UNIT_TESTS := $(filter-out $(INTEGRATION_TESTS),$(wildcard test/*.test.js))
ENV_FILE ?= .env

test:
	npx mocha $(UNIT_TESTS)

test-integration:
	set -a; [ ! -f $(ENV_FILE) ] || . $(abspath $(ENV_FILE)); set +a; \
	npx mocha --timeout 60000 $(INTEGRATION_TESTS)
