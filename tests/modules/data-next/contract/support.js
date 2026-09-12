import { expect } from 'bun:test';

const userFields = {
  active: 'boolean',
  meta: 'json?',
  name: 'string',
  score: 'number?',
  tags: ['string'],
};

const userIndexes = [{ fields: ['name'], unique: true }];

function declareUsers(data, name = 'user') {
  return data.model(name, { fields: userFields, indexes: userIndexes });
}

function userInput(name, overrides = {}) {
  return { active: true, meta: null, name, score: null, tags: [], ...overrides };
}

async function expectDataError(promise, code) {
  await expect(promise).rejects.toMatchObject({ code });
}

async function close(data) {
  await data.close();
}

export { close, declareUsers, expectDataError, userInput };
