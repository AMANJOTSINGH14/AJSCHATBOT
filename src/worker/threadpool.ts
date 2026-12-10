// Milestone 18: snapshots copy and link thousands of files at once through Node's thread pool,
// which has only 4 threads by default. Must run before anything uses the pool, so it is the
// worker entry point's FIRST import. An explicit UV_THREADPOOL_SIZE from the environment wins.
process.env.UV_THREADPOOL_SIZE ??= "16";
