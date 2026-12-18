"""Compare full-race paths and speed traces for policies on the same start."""

import argparse
import json
from pathlib import Path

import matplotlib.pyplot as plt
import numpy as np
from matplotlib import font_manager
from matplotlib.lines import Line2D


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("before", type=Path)
    parser.add_argument("after", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--specialist", type=Path)
    parser.add_argument("--title", default="Cross-track driving comparison")
    parser.add_argument("--before-label", default="Original weights")
    parser.add_argument("--after-label")
    args = parser.parse_args()
    files = [args.before, args.after] + ([args.specialist] if args.specialist else [])
    runs = [json.loads(p.read_text()) for p in files]
    if any(r["signature"] != runs[0]["signature"] or
           r["controls"]["startOffset"] != runs[0]["controls"]["startOffset"] for r in runs[1:]):
        parser.error("Tracks, physics, and start points must match for both recordings")
    for family in ("PingFang SC", "Heiti SC", "Noto Sans CJK SC", "Microsoft YaHei"):
        if family in font_manager.get_font_names():
            plt.rcParams["font.family"] = family
            break

    route = np.asarray(runs[0]["route"])
    route = np.vstack([route, route[0]])
    colors = ["#a25230", "#007565", "#325e95"]
    labels = [args.before_label, args.after_label or ("Dual-track model" if args.specialist else "After adaptation training"), "Single-track model"]
    fig, axes = plt.subplots(2, len(runs), figsize=(4.8 * len(runs), 7.5), height_ratios=(2, 1),
                             sharex="row", sharey="row", layout="constrained")
    fig.suptitle(args.title, fontsize=18)
    for col, (run, name, color) in enumerate(zip(runs, labels, colors)):
        frames = np.asarray(run["frames"])
        columns = {key: frames[:, i] for i, key in enumerate(run["columns"])}
        x, z = columns["x"], columns["z"]
        time, speed = columns["timeMs"] / 1000, columns["speedKmh"]
        hits = np.diff(columns["collisions"], prepend=0) > 0
        plan, velocity = axes[:, col]
        plan.plot(route[:, 0], route[:, 1], color="#b9c5c6", lw=3)
        plan.plot(x, z, color=color, lw=1.4)
        plan.scatter(x[hits], z[hits], marker="x", s=22, color="#612342", zorder=3)
        plan.scatter(x[-1], z[-1], s=65, facecolor="white", edgecolor=color, linewidth=2, zorder=4)
        result = run["result"]
        status = "Finish" if result["completed"] else f"Aborted at full course {result['progress']:.1%}"
        plan.set_title(f"{name} · {status} · Collision {result['collisions']} times")
        plan.set_aspect("equal", adjustable="box")
        plan.set_xlabel("X (meters)")
        velocity.plot(time, speed, color=color, lw=1.1)
        velocity.scatter(time[hits], speed[hits], marker="x", s=16, color="#612342")
        velocity.set_xlabel("After simulated start (seconds)")
        for ax in (plan, velocity):
            ax.grid(alpha=0.15)
            ax.spines[["top", "right"]].set_visible(False)
    axes[0, 0].set_ylabel("Z (meters)")
    axes[1, 0].set_ylabel("Speed (km/h)")
    axes[1, 0].set_ylim(bottom=0)
    axes[0, -1].legend(handles=[
        Line2D([], [], color="#b9c5c6", lw=3, label="Track centerline"),
        Line2D([], [], color="#612342", marker="x", ls="", label="Collisions"),
        Line2D([], [], color="#354749", marker="o", mfc="white", ls="", label="Last position"),
    ], fontsize=8, loc="best", frameon=True)
    with args.output.open("xb") as out:
        fig.savefig(out, format="png", dpi=150)
    plt.close(fig)


if __name__ == "__main__":
    main()
