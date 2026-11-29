# SirenSong, live

A whale early-warning demo that runs on live ship positions from the Baltic Sea.

Ships kill whales by hitting them, and speed decides whether a strike is lethal: on the
Vanderlaan and Taggart (2007) curve the app uses, a strike at 19 knots is lethal about 95% of
the time and one at 10 knots about 31%. SirenSong listens for whale calls with a small neural
network, works out which ships are heading for the whale, and drafts the advisory each bridge
would receive: slow to 10 knots.

![The live chart: real ships from the Baltic AIS feed, simulated whales and hydrophones](docs/screenshots/01-live-chart.png)

| Guided demo: a ship heading for a whale | The ship acknowledges the advisory | Listening room: a real right whale recording |
|---|---|---|
| ![](docs/screenshots/02-guided-demo-threat.png) | ![](docs/screenshots/03-guided-demo-advisory.png) | ![](docs/screenshots/04-listening-room.png) |

## Run it

You need Node.js 18 or newer. There is nothing to install.

    node server.js

Then open http://localhost:8080. To use another port: `PORT=3000 node server.js`.

The dot beside the clock turns green and reads "Live AIS" when real ships are arriving.
If the page says "Simulated traffic", it could not reach `/api/ships`; check the terminal
running `server.js` for the reason.

## What is live and what is not

- **Live:** ship positions, names, types, speeds and courses, from Fintraffic's open
  Digitraffic AIS service. The server asks for new positions at most every 10 seconds
  and the page refreshes every 15.
- **Real but static:** the coastline, from OpenStreetMap land polygons.
- **Derived each time:** hydrophone sites and whale home ranges, chosen from where the
  ships on the chart are heading.
- **Simulated:** the whales and their calls. No public live whale feed exists, and right
  whales, orcas and humpbacks do not live in the Baltic.
- **What-if:** real ships never receive your advisories. With "What if ships obeyed"
  ticked, the chart shows a twin of each advised ship slowing down and a hollow outline
  where the real ship actually is.

"Fast-forward 45 min" freezes the live picture and runs it forward with every ship
holding its current course and speed, then returns to live.

## Playing

- **Talk** to a character and pick a reply. Good answers raise her trust. Each character
  has 16 scenes, two of them built from the ships on the chart; none repeats until you
  have seen them all.
- **Feed** her. Each food costs a treat; each character has a favourite.
- **Take the radio yourself** to stop automatic advisories. Call ships from the table,
  the chart, or the card of the character they threaten. Fast calls earn more trust.
- Correct answers in the listening room earn treats and retrain the detector.
- **Run guided demo** walks through the whole story with captions.
- Click a ship on the chart to read the advisory its bridge would receive.
- **Risk hotspots** shows where fast ships cross whale zones, and suggests a 10-knot zone.
- **Rush hour** is a 60-second arcade round: click ships heading for a whale to slow them.
- The Cast switch changes the characters' style and variant. **Reset game** clears progress.

Progress is saved in your browser.

## Live hydrophone

The "Live hydrophone" panel plays real underwater sound from Orcasound's public hydrophones
in the Salish Sea (Washington State), where orcas actually live. Press "Start listening":
the server fetches the newest few seconds of the stream, and the page runs the detector on
it. This is separate from the Baltic chart; no free hydrophone stream exists there.

Checked against the real Orcasound streams on 29 November 2026: the server found the live
stream for each working station and served its newest 10-second segments, which held real, non-silent
AAC sound at 48 kHz, under a minute old. Orcasound Lab, Bush Point and Sunset Bay were live
all day; North San Juan Channel was offline in the morning and live again by evening; Port
Townsend was offline. Stations go up and down. If
a station has stopped, the panel says so and asks you to pick another, rather than playing
old sound as live. For more detail, run `node server.js --debug` and check what it prints
for the hydrophone.

Live audio: Orcasound (orcasound.net), open data on AWS.

## Real whale recordings

The listening room has four real hydrophone recordings built in (`public/recordings/`):
two of North Atlantic right whales, one humpback song and one of killer whales. Press one
and the page cuts it into 1.5-second windows, classifies each, and reports how many the
detector recognised. The detector trains only on synthetic calls, so this is a real test.
If it gets a window wrong, click the right species and it learns from it.

"Test a real recording" does the same for any audio file of your own.

## The AI in SirenSong, and how well it works

The whale detector is a neural network written from scratch in JavaScript, with no ML
library: log-frequency spectrogram features from each 1.5-second clip, one hidden layer of 32
units, a softmax over five classes (right whale, orca, humpback, ship noise, ambient sea),
trained with Adam. It trains in the browser on synthetic calls each time the page loads.
Answers given in the listening room are added as training data and it retrains on the spot
(active learning).

`node tools/evaluate.js` runs the exact code shipped in `public/index.html` and measures it
(it needs ffmpeg to decode the recordings; about a minute). The full results and their
limits are in [EVALUATION.md](EVALUATION.md). In short, over 10 seeds:

| | Held-out synthetic field clips |
|---|---|
| Always guess one class | 20.0% |
| Nearest centroid, same features | 65.7% |
| 5-nearest neighbour, same features | 52.4% |
| **The neural network** | **79.5%** (range 75.5% to 84.5%) |
| After 90 simulated volunteer labels (active learning) | 85.8% on a 1,000-clip set, from 78.3% |

On the real NOAA recordings, which it never trained on, it names the right species in about
62 to 67% of the windows that contain a call. That is no better than the nearest-centroid
baseline: the network's advantage on synthetic data does not carry over to real audio. It
trains on synthetic calls and has been tested on four short recordings, so it is a
demonstration of the method, not a tool ready for use at sea.

## If the ship feed does not work

Checked against the live Digitraffic service on 29 November 2026 (around 17:30 UTC): the
reply matched what `server.js` expects, vessel names loaded (about 880), and the charts
showed 128 ships in Helsinki to Tallinn, 36 in the Åland Sea and 48 in the Eastern Gulf of
Finland, all named, all inside their chart, with speeds in knots. The service refuses
requests that do not accept gzip (HTTP 406); `server.js` sends the right headers. If the
feed cannot be reached, the server answers with the reason and the page falls back to
"Simulated traffic". If the terminal shows errors or zero ships:

1. Run `node server.js --debug`. It prints the first raw record of each reply.
2. Compare the field names with `readLocation` and `readMeta` in `server.js`. They
   expect `geometry.coordinates` as `[lon, lat]`, and `sog`, `cog`, `timestampExternal`,
   `name`, `shipType`, `referencePointA` and `referencePointB`.
3. Open http://localhost:8080/api/health to see whether vessel names loaded.

Charts other than Helsinki to Tallinn may show few ships, depending on coverage.

## Files

- `server.js`: serves the page and proxies the ship feed. No dependencies.
- `public/index.html`: the whole app in one file.
- `regions.json`: the chart boundaries the server trims ship data to.
- `tools/evaluate.js` and `EVALUATION.md`: the detector's evaluation and its results.
- `docs/screenshots/`: screenshots of the app.

## How it was built, and with which AI tools

Built by Moeen Shahid and Nathan Jia. SirenSong was first built on 21 November 2026 at
EurekaHacks Jr, a one-day hackathon on marine animal conservation (commit `50f4b9e`).

We built it with **Claude Code**, an AI coding assistant, which wrote most of the code from
our direction: we chose the problem, the data sources and the science, and tested and
decided what went in. On 29 November, for the STEM2Connect AI Hackathon, we used Claude Code
agents to:

- check the ship and hydrophone feeds against the real services, and stop the hydrophone
  panel from playing old sound from an offline station as if it were live;
- write the evaluation (`tools/evaluate.js`, `EVALUATION.md`);
- test every feature in a real browser and fix what was broken: the Feed button after Talk,
  the radio hint during the guided demo, a caption that vanished too fast, the empty Rush
  hour board, an unclear audio error, a recording-length caption, and contrast and
  accessibility problems;
- take the screenshots above.

The detector itself is the AI inside the project, described above.

## Credits

- Ship data: Source Fintraffic / Digitraffic, licence CC 4.0 BY.
- Coastline: © OpenStreetMap contributors, ODbL.
- Whale recordings: NOAA Fisheries, Sounds in the Ocean. The killer whale file is credited
  in its name to AWI and Van Opzeeland.
- Strike lethality curve: Vanderlaan and Taggart (2007).
- Rin, Kana and Mio are original characters.
