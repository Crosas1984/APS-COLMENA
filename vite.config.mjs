import { defineConfig } from 'vite';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const projectRoot = process.cwd();

function resolveCjsPackageFile(packageName, fileName) {
  const directPath = path.resolve(projectRoot, 'node_modules', packageName, 'cjs', fileName);
  if (fs.existsSync(directPath)) return directPath;

  const pnpmRoot = path.resolve(projectRoot, 'node_modules', '.pnpm');
  const packageDir = fs.readdirSync(pnpmRoot).find((entry) => entry.startsWith(`${packageName}@`));
  if (!packageDir) throw new Error(`No se encontró ${packageName} en node_modules/.pnpm`);

  return path.resolve(pnpmRoot, packageDir, 'node_modules', packageName, 'cjs', fileName);
}

function cjsToEsm(sourcePath, requires = {}) {
  const source = fs.readFileSync(sourcePath, 'utf8');
  const exportNames = [...source.matchAll(/exports\.([A-Za-z_$][\w$]*)\s*=/g)]
    .map((match) => match[1])
    .filter((name, index, all) => name !== 'default' && all.indexOf(name) === index);
  const requireCases = Object.entries(requires)
    .map(([moduleName, variableName]) => `if (id === ${JSON.stringify(moduleName)}) return ${variableName};`)
    .join('\n');
  const namedExports = exportNames.map((name) => `export const ${name} = runtime.${name};`).join('\n');

  return `
const module = { exports: {} };
const exports = module.exports;
const process = { env: { NODE_ENV: 'development' } };
const require = (id) => {
  ${requireCases}
  throw new Error('Módulo CommonJS no disponible en el navegador: ' + id);
};
(function (module, exports, require) {
${source}
})(module, exports, require);
const runtime = module.exports;
export default runtime;
${namedExports}
`;
}

const reactVirtual = 'virtual:aps-react';
const reactJsxRuntimeVirtual = 'virtual:aps-react-jsx-runtime';
const reactJsxDevRuntimeVirtual = 'virtual:aps-react-jsx-dev-runtime';
const reactDomVirtual = 'virtual:aps-react-dom';
const reactDomClientVirtual = 'virtual:aps-react-dom-client';
const schedulerVirtual = 'virtual:aps-scheduler';
const reactId = `\0${reactVirtual}`;
const reactJsxRuntimeId = `\0${reactJsxRuntimeVirtual}`;
const reactJsxDevRuntimeId = `\0${reactJsxDevRuntimeVirtual}`;
const reactDomId = `\0${reactDomVirtual}`;
const reactDomClientId = `\0${reactDomClientVirtual}`;
const schedulerId = `\0${schedulerVirtual}`;

const reactCjs = resolveCjsPackageFile('react', 'react.development.js');
const reactJsxRuntimeCjs = resolveCjsPackageFile('react', 'react-jsx-runtime.development.js');
const reactJsxDevRuntimeCjs = resolveCjsPackageFile('react', 'react-jsx-dev-runtime.development.js');
const reactDomCjs = resolveCjsPackageFile('react-dom', 'react-dom.development.js');
const reactDomClientCjs = resolveCjsPackageFile('react-dom', 'react-dom-client.development.js');
const schedulerCjs = resolveCjsPackageFile('scheduler', 'scheduler.development.js');

const reactCjsShim = {
  name: 'react-cjs-browser-shim',
  enforce: 'pre',
  resolveId(id) {
    const aliases = {
      react: reactId,
      'react/jsx-runtime': reactJsxRuntimeId,
      'react/jsx-dev-runtime': reactJsxDevRuntimeId,
      'react-dom': reactDomId,
      'react-dom/client': reactDomClientId,
      scheduler: schedulerId,
      [reactVirtual]: reactId,
      [reactJsxRuntimeVirtual]: reactJsxRuntimeId,
      [reactJsxDevRuntimeVirtual]: reactJsxDevRuntimeId,
      [reactDomVirtual]: reactDomId,
      [reactDomClientVirtual]: reactDomClientId,
      [schedulerVirtual]: schedulerId,
    };
    if (aliases[id]) return aliases[id];
    if ([reactId, reactJsxRuntimeId, reactJsxDevRuntimeId, reactDomId, reactDomClientId, schedulerId].includes(id)) return id;

    const normalizedId = id.replaceAll('\\', '/');
    if (normalizedId.endsWith('/node_modules/react/index.js')) return reactId;
    if (normalizedId.endsWith('/node_modules/react/jsx-runtime.js')) return reactJsxRuntimeId;
    if (normalizedId.endsWith('/node_modules/react/jsx-dev-runtime.js')) return reactJsxDevRuntimeId;
    if (normalizedId.endsWith('/node_modules/react-dom/index.js')) return reactDomId;
    if (normalizedId.endsWith('/node_modules/react-dom/client.js')) return reactDomClientId;
    if (normalizedId.endsWith('/node_modules/scheduler/index.js')) return schedulerId;
    return null;
  },
  load(id) {
    if (id === reactId) return cjsToEsm(reactCjs);
    if (id === reactJsxRuntimeId) {
      return `import React from ${JSON.stringify(reactVirtual)};\n${cjsToEsm(reactJsxRuntimeCjs, { react: 'React' })}`;
    }
    if (id === reactJsxDevRuntimeId) {
      return `import React from ${JSON.stringify(reactVirtual)};\n${cjsToEsm(reactJsxDevRuntimeCjs, { react: 'React' })}`;
    }
    if (id === schedulerId) return cjsToEsm(schedulerCjs);
    if (id === reactDomId) {
      return `import React from ${JSON.stringify(reactVirtual)};\n${cjsToEsm(reactDomCjs, { react: 'React' })}`;
    }
    if (id === reactDomClientId) {
      return `import React from ${JSON.stringify(reactVirtual)};\nimport ReactDOM from ${JSON.stringify(reactDomVirtual)};\nimport Scheduler from ${JSON.stringify(schedulerVirtual)};\n${cjsToEsm(reactDomClientCjs, { react: 'React', 'react-dom': 'ReactDOM', scheduler: 'Scheduler' })}`;
    }
    return null;
  },
};

const transpileTypescript = {
  name: 'transpile-typescript-in-process',
  enforce: 'pre',
  transform(code, id) {
    if (!/\.(tsx?|mts|cts)$/.test(id) || id.includes('/node_modules/')) return null;
    const result = ts.transpileModule(code, {
      fileName: id,
      compilerOptions: {
        target: ts.ScriptTarget.ES2020,
        module: ts.ModuleKind.ESNext,
        jsx: ts.JsxEmit.ReactJSX,
        sourceMap: true,
        isolatedModules: true,
      },
    });
    return {
      code: result.outputText,
      map: result.sourceMapText ? JSON.parse(result.sourceMapText) : null,
    };
  },
};

const replaceNodeEnvironment = {
  name: 'replace-node-environment-in-process',
  enforce: 'pre',
  transform(code, id) {
    if (!code.includes('process.env.NODE_ENV')) return null;
    return { code: code.replaceAll('process.env.NODE_ENV', '"development"'), map: null };
  },
};

export default defineConfig({
  plugins: [reactCjsShim, replaceNodeEnvironment, transpileTypescript],
  resolve: {
    preserveSymlinks: true,
    alias: [
      { find: 'react/jsx-runtime', replacement: reactJsxRuntimeVirtual },
      { find: 'react/jsx-dev-runtime', replacement: reactJsxDevRuntimeVirtual },
      { find: 'react-dom/client', replacement: reactDomClientVirtual },
      { find: 'react', replacement: reactVirtual },
      { find: 'react-dom', replacement: reactDomVirtual },
      { find: 'scheduler', replacement: schedulerVirtual },
    ],
  },
  esbuild: false,
  optimizeDeps: { noDiscovery: true },
  server: { host: '0.0.0.0', port: 5175, strictPort: true },
});
