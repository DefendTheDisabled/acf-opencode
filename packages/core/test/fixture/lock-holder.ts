// Another process holding Core's database lock, as an agent's script or a second program can.
//   hold <file> <ms>  BEGIN IMMEDIATE, print "held", keep the write lock for <ms>, COMMIT, print "released"
//   commit <file>     insert one row into lock_probe and commit at once, print "committed"
// close(true) before exit: Bun checkpoints a connection left open at exit, which would hold the lock again.
import { Database } from "bun:sqlite"

const [mode, file, ms] = process.argv.slice(2)
const db = new Database(file!)
db.run("PRAGMA busy_timeout = 5000")
if (mode === "hold") {
  db.run("begin immediate")
  console.log("held")
  await Bun.sleep(Number(ms))
  db.run("commit")
  db.close(true)
  console.log("released")
}
if (mode === "commit") {
  db.run("insert into lock_probe (note) values ('other process')")
  db.close(true)
  console.log("committed")
}
