const {randomUUID} = require('crypto');

module.exports = () => randomUUID().replace(/-/g, '');
