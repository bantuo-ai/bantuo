import { setShard } from './shard.ts';
setShard(5, 15);
await import('./baseline.suite.ts');
