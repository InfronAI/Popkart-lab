"""Plot paired first-lap trajectories and speeds around baseline collisions."""

import argparse
import json
from pathlib import Path

import matplotlib.pyplot as plt
import numpy as np
from matplotlib import font_manager


def first_lap(replay):
    cols = {name: i for i, name in enumerate(replay["columns"])}
    rows = np.asarray(replay["frames"], dtype=float)
    return {name: rows[rows[:, cols["lap"]] == 1, cols[name]]
            for name in ("x", "z", "speedKmh", "collisions", "timeMs")}


def distance(lap):
    return np.r_[0, np.hypot(np.diff(lap["x"]), np.diff(lap["z"])).cumsum()]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("before", type=Path)
    parser.add_argument("after", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--old-label", default="Previous Version")
    parser.add_argument("--new-label", default="New Version")
    args = parser.parse_args()
    replays = [json.loads(p.read_text()) for p in (args.before, args.after)]
    if (replays[0]["signature"] != replays[1]["signature"] or
            replays[0]["controls"]["startOffset"] != replays[1]["controls"]["startOffset"]):
        parser.error("Rules and Start Offsets for Both Rounds Must Be Consistent")
    laps = [first_lap(r) for r in replays]
    if any(len(lap["x"]) < 2 for lap in laps):
        parser.error("Both Trajectories Must Include First Lap Driving Records")
    old = laps[0]
    hits = np.flatnonzero(np.diff(old["collisions"], prepend=0) > 0)
    anchors = []
    for i in hits:
        if all(np.hypot(old["x"][i] - old["x"][j], old["z"][i] - old["z"][j]) > 35 for j in anchors):
            anchors.append(i)
    if not anchors:
        parser.error("Baseline First Lap Had No Collision Records")
    anchors = anchors[:3]
    for family in ("PingFang SC", "Heiti SC", "Noto Sans CJK SC", "Microsoft YaHei"):
        if family in font_manager.get_font_names():
            plt.rcParams["font.family"] = family
            break
    lengths = [distance(lap) for lap in laps]
    colors = ["#884831", "#006e77"]
    labels = [args.old_label, args.new_label]
    fig, axes = plt.subplots(2, len(anchors), squeeze=False, figsize=(4.4 * len(anchors), 6.1), layout="constrained")
    fig.suptitle("First Lap Collision Position and Cornering Speed", fontsize=17, weight="semibold")
    for col, anchor in enumerate(anchors):
        x, z = old["x"][anchor], old["z"][anchor]
        plan, speed = axes[:, col]
        for j, (lap, length) in enumerate(zip(laps, lengths)):
            # Disambiguate crossings by looking in the same part of the lap.
            nearby = np.abs(length / length[-1] - lengths[0][anchor] / lengths[0][-1]) < 0.12
            i = np.argmin(np.where(nearby, np.hypot(lap["x"] - x, lap["z"] - z), np.inf))
            delta = length - length[i]
            chosen = np.abs(delta) <= 100
            plan.plot(lap["x"][chosen] - x, lap["z"][chosen] - z, color=colors[j], lw=2, label=labels[j])
            speed.plot(delta[chosen], lap["speedKmh"][chosen], color=colors[j], lw=2)
        plan.scatter(0, 0, marker="x", color="#982c19", s=58, zorder=4)
        plan.set(aspect="equal", title=f"Baseline Collision {old['timeMs'][anchor] / 1000:.2f} s",
                 xlabel="Relative X (m)", ylabel="Relative Z (meters)")
        speed.axvline(0, color="#818b93", ls=":", lw=1)
        speed.set(xlabel="Distance to nearest point (meters)", ylabel="Speed (km/h)", xlim=(-100, 100))
        for ax in (plan, speed):
            ax.grid(alpha=0.18)
            ax.spines[["top", "right"]].set_visible(False)
        if col == 0:
            plan.legend(frameon=False, fontsize=9)
    with args.output.open("xb") as out:
        fig.savefig(out, format="png", dpi=160)
    plt.close(fig)


if __name__ == "__main__":
    main()
