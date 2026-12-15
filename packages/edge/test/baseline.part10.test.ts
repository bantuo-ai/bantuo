import { setShard } from './shard.ts';
setShard(10, 15);
await import('./baseline.suite.ts');
