module.exports = {
  preset: '@react-native/jest-preset',
  testMatch: ['**/__tests__/**/*.test.ts', '**/__tests__/**/*.test.tsx'],
  testTimeout: 30000,
  // Babel transforms shared/ files too. Use this app’s pinned helpers.
  modulePaths: ['<rootDir>/node_modules'],
  // pnpm's real paths include a .pnpm store layer before package names.
  transformIgnorePatterns: ['node_modules/(?!((?:.pnpm/)?(?:react-native|@react-native|react-native-safe-area-context)))'],
};
