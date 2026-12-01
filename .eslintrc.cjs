module.exports = {
    root: true,
    env: { es2022: true },
    parserOptions: { ecmaVersion: 2022 },
    extends: ['eslint:recommended'],
    rules: {
        'no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
    overrides: [
        {
            files: [
                '.eslintrc.cjs',
                'src/**/*.js',
                'test/**/*.js',
                'test-support/**/*.cjs',
            ],
            env: { node: true },
            globals: {
                fetch: 'readonly',
                FormData: 'readonly',
                AbortSignal: 'readonly',
            },
        },
        {
            files: ['public/scripts/**/*.js'],
            env: { browser: true },
        },
        {
            files: ['public/scripts/text-parser.js'],
            env: { node: true },
        },
        {
            files: [
                'public/scripts/publish.js',
                'public/scripts/upload.js',
                'public/scripts/hide-reply.js',
            ],
            globals: {
                processFormAsync: 'readonly',
                onAsyncRequestStarting: 'readonly',
                onAsyncRequestEnded: 'readonly',
            },
        },
    ],
};
