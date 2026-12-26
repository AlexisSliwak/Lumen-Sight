import tseslint from 'typescript-eslint';
import hooks from 'eslint-plugin-react-hooks';
export default tseslint.config({ignores: ['src/generated/**']}, ...tseslint.configs.recommended, {
  files: ['**/*.ts', '**/*.tsx'],
  plugins: {'react-hooks': hooks},
  rules: {'react-hooks/rules-of-hooks': 'error', 'react-hooks/exhaustive-deps': 'error', '@typescript-eslint/no-explicit-any': 'error', '@typescript-eslint/no-non-null-assertion': 'error'},
});
