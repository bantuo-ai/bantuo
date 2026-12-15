import { setShard } from './shard.ts';
setShard(1, 15);
await import('./baseline.suite.ts');
