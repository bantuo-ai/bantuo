import { setShard } from './shard.ts';
setShard(3, 15);
await import('./baseline.suite.ts');
