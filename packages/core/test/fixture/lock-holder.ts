// Another process holding Core's database lock, as an agent's script or a second program can.
//   hold <file>    BEGIN IMMEDIATE, print "held", keep the write lock until a line arrives on stdin,
//                  COMMIT, print "released". After 20 s without one it lets go anyway and exits 3,
//                  so a failed test never leaves it running and a test that lost it cannot pass.
//   commit <file>  insert one row into lock_probe and commit at once, print "committed"
// close(true) before exit: Bun checkpoints a connection left open at exit, which would hold the lock again.
import { Database } from "bun:sqlite"

const mode = process.argv[2]
const file = process.argv[3]
if (file === undefined) throw new Error("usage: lock-holder.ts hold|commit <file>")
const db = new Database(file)
db.run("PRAGMA busy_timeout = 5000")
if (mode === "hold") {
  db.run("begin immediate")
  console.log("held")
  const signal = (async () => {
    for await (const line of console) return line
  })()
  const told = await Promise.race([signal.then(() => true), Bun.sleep(20_000).then(() => false)])
  db.run("commit")
  db.close(true)
  await Bun.write(Bun.stdout, "released\n")
  process.exit(told ? 0 : 3)
}
if (mode === "commit") {
  db.run("insert into lock_probe (note) values ('other process')")
  db.close(true)
  console.log("committed")
}
