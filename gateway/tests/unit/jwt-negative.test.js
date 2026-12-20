const jwt = require('jsonwebtoken');
process.env.JWT_SECRET = require('node:crypto').randomUUID();
jest.mock('../../src/config/database', () => ({query: jest.fn()}));
const {query} = require('../../src/config/database');
const {authenticate} = require('../../src/middleware/auth');
test.each([['HS256', -30], ['HS384', 60]])('reject %s lifetime %i', async (algorithm, expiresIn) => {
  const id = require('node:crypto').randomUUID();
  const token = jwt.sign({id}, process.env.JWT_SECRET, {algorithm, expiresIn});
  const res = {status: jest.fn().mockReturnThis(), json: jest.fn()};
  const next = jest.fn();
  await authenticate({headers:{authorization:'Bearer '+token}}, res, next);
  expect(res.status).toHaveBeenCalledWith(401);
  expect(query).not.toHaveBeenCalled();
  expect(next).not.toHaveBeenCalled();
});
