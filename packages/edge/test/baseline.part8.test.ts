import { setShard } from './shard.ts';
setShard(8, 15);
await import('./baseline.suite.ts');
