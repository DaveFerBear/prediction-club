// @polymarket/builder-relayer-client 0.0.8 prints signed Safe requests and
// signatures. Remove builder debug prints at bundle time, leaving application
// and other requests' loggers untouched.
module.exports = function omitRelayerPayloads(source) {
  return source.replace(/^[ \t]*console\.log\([^\n]*\);[ \t]*$/gm, '');
};
