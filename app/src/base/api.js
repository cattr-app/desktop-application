const Cattr = require('@amazingcat/node-cattr');
const keychain = require('../utils/keychain');
const { app } = require('electron');

const api = new Cattr();

api.axiosConfiguration.headers = {
  'User-Agent': `Cattr-Desktop/${app.getVersion()} (${process.platform}; ${process.arch})`,
};

api.tokenProvider = {

  get: keychain.getSavedToken,
  set: keychain.saveToken,

};

api.credentialsProvider = {

  get: keychain.getSavedCredentials,
  set: keychain.saveCredentials,

};

module.exports = api;
