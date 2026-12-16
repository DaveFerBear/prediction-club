/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  transpilePackages: ['@prediction-club/db', '@prediction-club/shared', '@prediction-club/ui'],
  webpack: (config) => {
    config.module.rules.push({
      test: /[\\/]@polymarket[\\/]builder-relayer-client[\\/]dist[\\/]builder[\\/].+\.js$/,
      loader: require.resolve('./scripts/omit-relayer-payloads.cjs'),
    });
    config.resolve.fallback = { fs: false, net: false, tls: false };
    config.externals.push('pino-pretty', 'lokijs', 'encoding', '@react-native-async-storage/async-storage');
    return config;
  },
};

module.exports = nextConfig;
