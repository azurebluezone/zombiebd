"use strict";

/**
 * lib/port-owner.js — who owns a listening port, and is systemd really
 * responsible for it?
 *
 * A process cgroup always names the per-user manager slice
 * (`user@<uid>.service`) when it was started from a terminal, a desktop
 * launcher, or a test. That slice is not a service unit: `systemctl --user
 * stop user@1000.service` fails with "Unit user@1000.service not loaded".
 * Treating it as "systemd-managed" made start.js refuse to boot and print a
 * stop command that can never work.
 *
 * Only a real unit name (for example zombiecoder-gateway.service) means
 * systemd owns the process and would restart it after a kill.
 */

const USER_MANAGER_RE = /^user@\d+\.service$/;

/** Last .service unit named in a cgroup line (the innermost owner). */
function unitFromCgroup(text) {
  const units = [...String(text || "").matchAll(/\/([\w@.\-]+\.service)(?=\/|$)/g)].map(
    (match) => match[1],
  );
  return units.length ? units[units.length - 1] : "";
}

/**
 * The unit systemd would restart, or "" when the process is not unit-managed.
 * `user@<uid>.service` is the user manager slice, never a managed unit.
 */
function managedUnitFromCgroup(text) {
  const unit = unitFromCgroup(text);
  if (!unit || USER_MANAGER_RE.test(unit)) return "";
  return unit;
}

/** True when a /proc/<pid>/cmdline string runs this project's server. */
function isProjectServerCommand(cmdline, projectRoot) {
  const cmd = String(cmdline || "").replace(/\0/g, " ");
  return Boolean(projectRoot) && cmd.includes(projectRoot) && /(start|api)\.js/.test(cmd);
}

module.exports = {
  USER_MANAGER_RE,
  unitFromCgroup,
  managedUnitFromCgroup,
  isProjectServerCommand,
};
