/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Shorten the window where a dev rebuild can replace a chunk mid-download.
  compress: process.env.NODE_ENV !== 'development',
  // Keep the dev compiler from walking every chain and wallet integration.
  experimental: {
    optimizePackageImports:
      process.env.NODE_ENV === 'development' ? ['viem/chains', 'viem', 'wagmi'] : [],
  },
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
