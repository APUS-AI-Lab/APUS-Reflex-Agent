import {standardDecoratorPlugin} from './vitest.shared.ts'
import {defineConfig} from 'vitest/config'
import tsconfigPaths from 'vite-tsconfig-paths'
export default defineConfig({plugins:[standardDecoratorPlugin(),tsconfigPaths({projects:['./tsconfig.base.json']})],test:{include:['packages/context/continuum/tests/*.spec.ts','packages/experimental/continuum-jev/tests/*.spec.ts'],maxWorkers:1,pool:'threads'}})
