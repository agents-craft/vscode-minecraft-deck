export default {
  version: '0.1.0',
  tests: [
    {
      label: 'integration',
      files: ['out/test/**/*.test.js'],
      version: 'stable',
      workspaceFolder: 'src/test/fixture',
    },
  ],
};
