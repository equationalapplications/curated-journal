/** @type {import('jest').Config} */
module.exports = {
  preset: 'jest-expo',
  setupFilesAfterEnv: ['<rootDir>/jest.setup.ts'],
  testMatch: ['**/__tests__/**/*.test.ts?(x)'],
  moduleNameMapper: {
    '\\.(css)$': '<rootDir>/__tests__/styleMock.js',
    '^@/(.*)$': '<rootDir>/src/$1',
    // d3-force 3.0.1 moved exports.default/main to an ESM-only
    // dist/d3-force.mjs that no jest transformer maps (jest-expo's transform
    // table covers .ts/.tsx/.js/.jsx only) and dropped src/ from the tarball.
    // Point the resolver at the UMD build, which jest can require directly;
    // the d3-.* allowlist in transformIgnorePatterns already covers the path.
    '^d3-force$': '<rootDir>/node_modules/d3-force/dist/d3-force.js',
  },
  transformIgnorePatterns: [
    'node_modules/(?!((jest-)?react-native|@react-native(-community)?)|expo(nent)?|@expo(nent)?/.*|@equationalapplications/.*|xstate|llama\\.rn|d3-.*)',
  ],
};
