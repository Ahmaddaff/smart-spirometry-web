'use strict';

const config = require('../config');

const driver = config.db.driver === 'mysql' ? require('./mysql') : require('./memory');

module.exports = driver;
