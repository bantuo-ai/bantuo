import { setShard } from './shard.ts';
setShard(2, 5);
await import('./threads.suite.ts');
