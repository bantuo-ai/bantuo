import { setShard } from './shard.ts';
setShard(2, 15);
await import('./baseline.suite.ts');
