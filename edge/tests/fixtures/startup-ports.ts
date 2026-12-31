import {EdgeApi} from '../../server.js';
import {CloudLink} from '../../services/cloud.js';
import {NativeCoreOracle} from '../../services/core-oracle.js';

// Preloaded only by startup-authority.test. Run the entry point without devices or listeners.
EdgeApi.prototype.listen = async () => ({host: '127.0.0.1', port: 0});
NativeCoreOracle.prototype.start = async () => {};
CloudLink.prototype.start = function () {
  const ready = {homes: [{home_id: 'home', expected_sequence: 1}]};
  this.emit('edge-ready', ready);
  this.emit('disconnected');
  this.emit('edge-ready', ready);
};
