// Cue positions are private, zero-based input rows in 980a1. Each lap follows
// its own telemetry. By default a cue starts at a measured event. A key press
// can precede its effect, and a visual landmark can fall between events.
export const guideSource = 'v64-relay-980a-90192';
export const guideHash = '14a6f0bc02365912c412a51792eca625c92fd26371e27520ecd021ac395f3311';
export const lapEnds = [5704, 11274];

const first = [
  ['Swerve left at start', [
    [0, 'Hold ↑ at start, tap ← lightly, drift towards the white line on the left.'],
    [118, 'When speed approaches 185 km/h, press → and Shift to drift right.'],
    [179, 'Release drift when car tail nears the left curb, prepare for mini-boost.'],
  ], 'No nitro at start. Drift left first to create space, then complete the first drift as the nose of the kart swings right.'],
  ['Alternating mini-boosts on straights', [
    [187, 'Drift out along the left white line, release ↑ briefly then press it again to mini-boost, followed by another boost.'],
    [195, 'When car slides towards the center, steer left to pull the nose of the kart back.'],
    [255, 'Boost when crossing the yellow line, then short drift, and boost again when moving towards the right side.'],
  ], 'These two boosts are close together at the start. During practice, first check if the car tail is firing, then practice left-right transitions, avoid hitting the curb by spamming throttle.'],
  ['Cut into first turn right', [
    [346, 'Boost when nearing the right curb. First nitro can appears top right, save it.'],
    [347, 'Short drift right, release as nose of the kart enters the turn, then boost twice following the arc.'],
    [497, 'Boost twice after passing the yellow right turn sign, aim for the arch ahead.'],
  ], 'Continuous boosting here can maintain speed. Save nitro for before the arch, still have power to accelerate during direction change.'],
  ['Direction change before and after arch', [
    [621, 'Align nose of the kart with arch, release ↑ briefly, press it again immediately, then press Ctrl for nitro.'],
    [639, 'When another nitro can appears top right, release ↑ once to mini-boost.'],
    [704, 'Release ↑ again when entering the arch, press it again and press Ctrl for the second nitro, drift towards the brick wall on the left.'],
  ], 'First nitro is consumed quickly and replenished. Insert a mini-boost in between, can accelerate again when entering the left turn.'],
  ['Continuous speed boost in long left turn', [
    [832, 'Enter turn along the left brick wall, nose of the kart to the left, start with two consecutive boosts.'],
    [867, 'Save first nitro can when it appears. Follow the black and yellow curb, then boost twice following the turn.'],
    [1045, 'When seeing the right turn sign ahead, gradually move away from the left curb, boost twice after exiting the turn.'],
  ], 'Car is still sliding sideways, straightening too early will cause it to run wide. Hold the inside line, to have space to cut into the right hairpin turn after exiting.'],
  ['Two nitro cans through right hairpin turn', [
    [1138, 'When second nitro can appears, steer right from the center, press Shift to drift.'],
    [1169, 'Boost when nose of the kart points towards the right stone wall, release drift along the wall base.'],
    [1231, 'While body follows right turn, release ↑, press it again then Ctrl. Replay shows this sequence twice.'],
  ], 'Used two nitro cans during direction change, creating two slots for subsequent drifts. Practice hitting entry direction first, then continuous nitro.'],
  ['Right turn exit', [
    [1269, 'Skim right black-yellow curb around turn, release ↑, straighten and connect mini-boost.'],
    [1325, 'After first nitro lights up, continue chain boost, guiding car left uphill.'],
    [1503, 'When two nitro cans are full, short drift, add one boost, straighten along left green-white curb.'],
  ], 'Slowest point of hairpin turn is passed. Save nitro, one can for uphill, one remaining after landing.'],
  ['Uphill summit double boost', [
    [1571, 'Follow left curb uphill. When summit blocks path, release ↑, press it again then Ctrl to nitro.'],
    [1652, 'Car jolts, then airborne. Hold throttle, aim nose at left curb.'],
    [1687, 'Near landing, press Ctrl for double boost, prepare for left drift.'],
  ], 'Summit here jolts twice. Nitro uphill, near end of longer airborne phase, double boost into left turn.'],
  ['Landing left drift activate EX', [
    [1694, 'Upon wheel landing, press ← and Shift, cut into turn along left brick wall.'],
    [1729, 'When nose turns along inner curb, release drift.'],
    [1758, 'Skim brick wall, press Space for EX. Second nitro lights up, road jolts, connect boost.'],
  ], 'Upon landing, car still slides outward. Pull direction into turn first, then EX, car accelerates along inner line.'],
  ['Left drift to right turn', [
    [1881, 'Leaving left wall, connect boost, release Shift, steer right.'],
    [1942, 'Near right black-yellow curb, boost, then boost again following turn.'],
    [2045, 'When nose aims at exit, boost again, save nitro.'],
  ], 'Nose is right, tail might still slide left. Wait for car to follow right turn, then nitro easier to aim at bridge entrance.'],
  ['High-speed turn double nitro', [
    [2107, 'See black-yellow barrier, release ↑, press it again then Ctrl to nitro, head towards right bridge entrance.'],
    [2118, 'Nitro refills quickly. Short drift left to adjust direction, connect mini-boost.'],
    [2218, 'Enter narrow lane with guardrails, release ↑ again, press it again then Ctrl for next nitro.'],
  ], 'Use first nitro first, full nitro has slots. Use second nitro after entering narrow lane, double boost for bridge.'],
  ['Straighten before bridge', [
    [2334, 'Follow white dashed line on bridge, double boost, pull nose towards center.'],
    [2380, 'Release ↑ for boost, when second nitro lights up, boost again.'],
    [2422, 'Short drift to straighten nose, boost after drift.'],
  ], 'Straighten car with white dashed line, guardrails won’t approach suddenly. Two nitro cans remain for long straight.'],
  ['Save one nitro for bridge entry', [
    [2544, 'Follow right guardrail. When black-yellow barrier nears end, release ↑, press it again then Ctrl to nitro.'],
    [2660, 'Bridge widens, double boost. Follow right white line straight, save other nitro.'],
  ], 'No mini-boost relay on bridge. After straightening, light steering inputs use nitro on straight.'],
  ['Skim right guardrail on bridge for nitro', [
    [2885, 'Near right guardrail, release ↑, press it again then Ctrl to use current nitro.'],
    [2908, 'Car parallel to guardrail, lightly skim, release direction when nitro bar is full.'],
    [3001, 'Hold ↑, then press Ctrl for double boost. Follow right white line, car parallel to guardrail.'],
  ], 'Two light scrapes this run, speed barely dropped. Practice straight line along guardrail, angled impact loses speed.'],
  ['Bridge end nitro refill', [
    [3260, 'After lightly scraping the right guardrail a second time, release ↑ briefly, then immediately press it back, followed by Ctrl to use the nitro can you have.'],
    [3364, 'A can will automatically refill in the top right. After activating nitro, hold ↑ without releasing for about 0.8 seconds, then press Ctrl for a double boost.', 'Ctrl'],
    [3468, 'When you see the yellow and black barrier, tap → to aim for the gap on the right. Don’t drift yet; wait until the road slopes downhill, then press → + Shift for a right drift.', 'Road marker'],
  ], 'Releasing the accelerator briefly can end the previous double boost, allowing you to activate nitro. Air collected from lightly scraping guardrails will automatically refill a can, no extra button press needed. After chaining a double boost, check the top right; you should still have a can left for crossing the bridge.',
  'Pressing the nitro button a second time right when the icon lights up is too early. During practice, count from the first press; a 0.8-second interval between two Ctrl presses allows for a double boost.'],
  ['Drift right off the bridge', [
    [3648, 'When the yellow and black barrier on the left is almost at its end, briefly release ↑, press it back, and then press Ctrl to use the can you saved.'],
    [3695, 'As the road begins to slope downwards, press → and Shift, entering the corner along the right guardrail.'],
    [3757, 'As the car’s front turns with the corner, release the drift first, then immediately chain a double boost.'],
  ], 'First, let the car follow the right arc of the downhill slope; you won’t need to make large steering adjustments while accelerating.'],
  ['Double boost chain on downhill right turn', [
    [3808, 'While going downhill, follow the white dashed line to the right, chain two boosts first, then add one more.'],
    [3900, 'When the blue directional sign appears by the bridge, grab a can, chain a mini-boost, then a short drift.'],
    [3962, 'Chain another boost as the car’s front is about to straighten, exiting the corner along the right guardrail.'],
  ], 'The first two boosts are very close together; during practice, focus on holding the right arc first. When exiting the corner, if the car’s front is aligned with the straight and you have a nitro can, you can chain into the next section.'],
  ['Swerve left before hairpin', [
    [4024, 'As the car straightens, briefly release ↑, press it back, and then press Ctrl to accelerate along the white line on the right.'],
    [4140, 'When you see the row of billboards ahead, chain a double boost.'],
    [4154, 'Tap Shift briefly, moving towards the green and white curb on the left.'],
    [4230, 'Before touching the left curb, tap Shift again briefly, releasing it as the car’s front points towards the corner entrance.'],
  ], 'First, turn left, immediately followed by a hairpin to the right. Move to the left first; this gives you space for the car’s tail to swing out when turning right.'],
  ['Boost then nitro before hairpin', [
    [4333, 'Approach the green and white curb on the left; when nitro lights up, chain a mini-boost then a short drift.'],
    [4391, 'Release the drift as the car’s front leaves the left curb, looking towards the corner entrance on the right.'],
    [4398, 'Aim for the corner entrance on the right, briefly release ↑, press it back, and then press Ctrl to use the can you just collected.'],
  ], 'First, use a mini-boost to change direction, then let the nitro guide the car into the right turn. Whether you can hug the inside on exit is more important than pressing the button early.',
  'In actual runs, chaining mini-boosts and activating nitro early after landing the second jump is slightly faster, but on the next lap’s straight, it’s about 0.02 seconds slower.'],
  ['Hug right side around hairpin', [
    [4514, 'Hug the green and white curb on the right, chain a double boost, and follow the wall around the corner apex.'],
    [4680, 'As the right streetlamp slides past your car and the left turn sign appears ahead, steer left.', 'Road marker'],
  ], 'The car’s speed will drop here, and the tail is still sliding outwards. Change direction after rounding the apex to successfully handle the sharp left turn that follows.'],
  ['Sharp reverse turn hugging left', [
    [4734, 'When you see the left turn sign, chain a mini-boost when nitro lights up.'],
    [4742, 'Press ← and Shift to steer left.'],
    [4798, 'When the car’s front points towards the black and yellow curb, briefly release ↑, press it back, and then press Ctrl to activate nitro.'],
    [4816, 'Release the drift along the inside, skimming the curb under the left streetlamp.'],
  ], 'Speed loss is minimal when lightly scraping the curb here; the sharp turn itself reduces speed. When hugging the edge, don’t point the car’s front at the wall; leave room for steering on the next acceleration.'],
  ['Activate EX boost before jump ramp', [
    [4883, 'Chain a mini-boost along the black and yellow curb on the left; as the car’s front starts to straighten, press Space to activate EX.'],
    [4933, 'Chain another mini-boost after nitro lights up, moving towards the white line on the left side of the ramp’s peak.'],
    [5007, 'When you can barely see the road beyond the ramp, briefly release ↑, press it back, and then press Ctrl to go straight up the ramp.'],
  ], 'When exiting sharp turns, speed is only about 200 km/h. Use EX first, then nitro, to bring speed back above 270 km/h before jumping.'],
  ['First jump lands on main road', [
    [5033, 'Fly off along the white line on the left, aiming for the gray lane next to the pink sidewalk.'],
    [5123, 'Double boost when nearing landing, keep throttle pressed.'],
    [5137, 'Landing on the main road, use this short flat section between jumps to move towards the yellow center line.'],
  ], 'Where the first jump lands determines where the second jump can take off. On the first lap, also leave space for the next turn after crossing the finish line.',
  'Previously tried the left stairs on the first lap; the fastest time then still lost to the main road group by about 0.1 seconds.'],
  ['Second jump landing, then right drift', [
    [5218, 'Second flight, follow the center yellow line aiming downhill.'],
    [5283, 'When wheels land back on the gray surface, press → and Shift, cutting towards the right streetlight.'],
    [5343, 'After the car nose turns into the right turn, release drift, letting the car continue hugging the turn.'],
  ], 'Soon after landing, reach the right turn. Turn enough first, only by staying close to the inside can you have a chance to recover speed with a mini-boost.'],
  ['Final turn, four boosts', [
    [5393, 'When going around the right streetlight, first boost, while the car is still sliding, then second boost.'],
    [5500, 'When the red and white arrow ahead appears, continue with the right turn and add two more boosts.'],
  ], 'After crossing the finish line on the first lap, continue driving. Use this series of mini-boosts to exit the turn, saving the nitro just accumulated for the next lap.'],
  ['Cross finish line with two nitro cans', [
    [5526, 'When the first can lights up, short drift to correct direction, boost towards the finish banner.'],
    [5643, 'Boost again along the straight, watch the second nitro bar in the upper right corner.'],
    [5679, 'When nearing the timing line, briefly release ↑, press it again to boost, then the second can will light up.'],
    [5681, 'Drift again when almost on the red and white timing line, slide across the line with two nitro cans.'],
  ], 'Let this drift cross the timing line, you can boost at the start of the next lap, with two cans still available.'],
];

const second = [
  ['Cross line, release drift', [
    [5704, 'Cross the line with the previous lap’s drift, keep accelerating, don’t use nitro yet.'],
    [5741, 'When the car nose turns back to the straight, briefly release ↑ for a mini-boost, then release drift.'],
  ], 'Speed is already high when crossing the line. Use the mini-boost left from the last drift first, then use nitro once the car is straightened.'],
  ['Use one nitro can on the straight', [
    [5804, 'On the start straight, hold ↑, tap Ctrl for one nitro can, save the other.'],
    [5920, 'Double boost when the car body is parallel to the yellow line.'],
    [5965, 'Approaching the first turn, short drift to the right, release when the car nose starts turning right.'],
  ], 'No need to restart on the second lap. Use one nitro can to maintain straight speed, and also create space for nitro collection at the first turn.'],
  ['Right turn, four consecutive boosts', [
    [6090, 'Enter the right turn, quickly release ↑ twice, listen for two mini-boost sounds.'],
    [6161, 'Continue along the right arc for the third boost, aiming for the arch ahead.'],
    [6221, 'When the second can lights up, short drift, then fourth boost, release drift into the gate.'],
  ], 'Connect the first two boosts first, then follow the rhythm of exiting the turn with the last two boosts. You should have two cans by the time you reach the arch.'],
  ['Through the arch into the left turn', [
    [6285, 'When the car is under the arch, release ↑ briefly, then press it again and tap Ctrl. Do this twice consecutively, using up two nitro cans.'],
    [6298, 'Short drift to point the car nose left, move towards the left brick wall.'],
    [6401, 'After exiting, follow the left turn with a double boost, preparing for consecutive boosts.'],
  ], 'After using up both nitro cans, the next section relies on mini-boosts for speed. Set up the entry angle in advance, and you’ll need fewer direction corrections during consecutive boosts.'],
  ['Long left turn, six boosts', [
    [6428, 'Approaching the left brick wall, first two consecutive boosts, then add one more along the turn.'],
    [6562, 'Continue left along the black and yellow curb, then add three more boosts, about half a second apart.'],
    [6685, 'On the last boost, move towards the yellow line, preparing to change direction to the right.'],
  ], 'The first three boosts are close together, the last three are more evenly spaced. Don’t just mash the throttle; wait until the previous boost is almost over to connect, and you can boost again when changing direction.',
  'Tried moving the second-to-last boost slightly back this run, couldn’t connect the next boost. Only after readjusting the corner entry direction could I connect the full boost sequence.'],
  ['Direction change right after refuel', [
    [6716, 'When the first nitro bar lights up, steer right and press Shift to initiate drift.'],
    [6747, 'While the rear is still sliding left, use one boost, continue to steer the front right.'],
    [6809, 'After releasing drift, briefly release ↑, then press it again to use the nitro just accumulated with Ctrl.'],
  ], 'Front steers right first, body follows a moment later. Open nitro when the car starts moving right, easier to hug the inside of the right hairpin.'],
  ['Accumulate two nitros in the right hairpin.', [
    [6850, 'Follow the right stone wall around the apex, release ↑ to connect a mini-boost.'],
    [6902, 'Keep the first nitro bar lit for now, connect a triple boost while straightening the car out of the corner.'],
    [7090, 'Accumulate two full nitros before the uphill, move towards the left curb, then use one boost.'],
  ], 'The rear slides wide in the hairpin. Use a mini-boost to bring the car uphill, saving one nitro for the hilltop and another for after landing.'],
  ['Stabilize direction at hilltop.', [
    [7154, 'Go uphill along the left curb. Near the hilltop, briefly release ↑, then press it again to activate nitro with Ctrl.'],
    [7221, 'Stabilize direction when front wheels lift off, hold ↑, aim for the lane next to the left brick wall.'],
    [7270, 'As the front drops, just before hitting the ground, press Ctrl to connect a double boost.'],
  ], 'Only one jump at the hilltop this lap. Align direction before takeoff, connect a double boost just before landing, then drift left as soon as wheels touch down.'],
  ['Use EX after drifting left on landing.', [
    [7272, 'Drift left immediately upon landing, hugging the left brick wall.'],
    [7306, 'Release drift as soon as the front turns into the corner, then immediately press Space to use EX.'],
    [7387, 'When the second nitro bar lights up, use a mini-boost during the bumpy section.'],
  ], 'This lap, use EX quickly after releasing drift, earlier than the first lap. During practice, check if the front is turning along the inside curb.'],
  ['Speed up from left turn to right turn.', [
    [7455, 'Connect one boost out of the left turn, steer right after releasing drift.'],
    [7517, 'Use two boosts near the black and yellow curb on the right, gradually straightening the car.'],
    [7620, 'Use one boost upon seeing the bridge entrance, save both nitros for the next section.'],
  ], 'This is one of the fastest sections. Let the car go straight out of the exit first, so you don’t have to steer sharply while accelerating.'],
  ['Adjust direction exiting high-speed corner.', [
    [7682, 'When you see the black and yellow barrier ahead, briefly release ↑, then press it again to activate nitro with Ctrl.'],
    [7693, 'Refuel two nitros in the top right, short drift left to correct direction, connect one boost then release drift.'],
    [7785, 'Enter the right bridge lane, then briefly release ↑, press it again to open the next nitro with Ctrl.'],
  ], 'You’ll still slide outwards after the high-speed right turn. Correct slightly to the left, guiding the car along the narrow bridge lane, with one nitro remaining.'],
  ['Stop sideways slide before bridge.', [
    [7901, 'Connect a double boost along the white dashed line on the bridge, bringing the front towards the center of the road.'],
    [7953, 'Use one boost first, then another when the second nitro bar lights up.'],
    [7996, 'Short drift on the white dashed line, aligning the car parallel to the right guardrail. Connect a third boost after releasing drift.'],
  ], 'Don’t hug the guardrail immediately after the second boost, let the rear catch up to the front first. The straighter the car is during the third boost, the less correction needed after the bridge.'],
  ['Hug the right side at the long bridge entrance.', [
    [8119, 'Follow the right guardrail. When the barrier is almost at its end, briefly release ↑, then press it again to activate nitro with Ctrl.'],
    [8235, 'Use a double boost after the bridge widens. Use light taps on the direction keys to stay close to the right white line.'],
  ], 'Not many mini-boosts available on the bridge to compensate. First, parallel the car with the guardrail, then slowly close the gap.'],
  ['Two light scrapes on the bridge.', [
    [8477, 'Approach the right guardrail, briefly release ↑, then press it again to use the remaining nitro with Ctrl. Lightly scrape when the car is nearly parallel to the guardrail to refuel one nitro.'],
    [8593, 'Hold ↑ down, then press Ctrl for a double boost, driving straight along the right white line.'],
    [8818, 'Scrape the right guardrail again, check the top right corner, two full nitros will be accumulated this lap.'],
  ], 'Two light scrapes. Unlike the first lap, two cans lit up before the next nitro position.'],
  ['Save one can for the bridge end downhill.', [
    [8852, 'Both cans on the top right lit up, release throttle ↑, press it again immediately, use one can with Ctrl.'],
    [8951, 'Go straight along the white line on the right. Hold ↑, nitro for about 0.8 seconds, then press Ctrl for double boost.', 'Ctrl'],
    [9035, 'When you see the yellow and black barrier, tap → to aim for the gap on the right. Don’t drift yet; wait until the road slopes downhill, then press → + Shift for a right drift.', 'Road marker'],
  ], 'Stabilize the nose of the kart at the bridge end, one can is usable downhill. Speed near 290 km/h, slight steering is enough.'],
  ['At the bridge end, finish drift and connect double boost.', [
    [9236, 'When the left barrier is almost at its end, release ↑ briefly, press it again to use the saved can with Ctrl.'],
    [9270, 'Enter the corner along the right guardrail, drift and steer the nose of the kart to the right.'],
    [9333, 'Finish drift first, then press Ctrl. When the car body touches the dashed white line, tap Shift for a short drift, double boost will light up immediately.'],
  ], 'When the right guardrail drops, finish drift and do another short drift. When double boost lights up, the nose of the kart is already aimed at the downhill right corner, then you can chain boosts along the curve.'],
  ['Downhill right corner chain boost.', [
    [9392, 'Go downhill along the dashed white line, release and press ↑ for a boost, then quickly do another along the right corner.'],
    [9475, 'Connect a boost when nitro lights up, use a short drift to bring the nose of the kart back.'],
    [9537, 'Boost again at the exit, go straight along the guardrail.'],
  ], 'First two boosts are close. After the second boost, wait for a can to light up on the top right before boosting, nose of the kart is easier to aim at the exit.'],
  ['Swerve left before hairpin', [
    [9599, 'Go straight along the white line on the right, release ↑ briefly, press it again to nitro with Ctrl.'],
    [9715, 'Connect double boost when the billboard ahead gets closer.'],
    [9800, 'Slightly tap drift to the left, lean towards the green and white curb on the left.'],
  ], 'Go straight first to use more speed from the downhill. After leaning left, there will be enough steering space for the upcoming right hairpin.'],
  ['Replenish nitro and boost before the hairpin.', [
    [9907, 'Stay close to the green and white curb on the left, when nitro lights up, drift to the right and connect a mini-boost.'],
    [9963, 'Finish drift when the nose of the kart is aimed at the right corner entrance.'],
    [9971, 'Go along the right corner, release ↑ briefly, press it again to use the newly saved can with Ctrl.'],
  ], 'After this nitro, there are two sharp opposite turns. Reduce steering correction when entering the corner, easier to stick to the inside later.',
  'One run was slightly fast entering the corner, falling behind when landing the second jump. Compare by completing both jumps.'],
  ['Go around the right hairpin.', [
    [10087, 'Stay close to the green and white curb on the right, connect double boost and go around along the wall.'],
    [10258, 'Stay close to the green and white curb on the right, prepare to change direction to the left when you see the left turn sign ahead.', 'Road marker'],
  ], 'The car tail is still sliding outwards, straightening the nose of the kart too early will move away from the inside. Go around the apex first, then the upcoming left hairpin won’t require rushing the turn.'],
  ['Left hairpin, boost close to the edge.', [
    [10308, 'Just saved one can, connect a boost first, then press ← and Shift to enter the left corner.'],
    [10372, 'When the nose of the kart is facing the black and yellow curb on the left, release ↑ briefly, press it again to nitro with Ctrl, finish drift along the inside.'],
    [10408, 'Lightly scrape along the curb under the streetlight, nose of the kart follows the curve.'],
  ], 'The uphill is coming soon after the left corner exit. After staying close to the edge, the nose of the kart must turn back, otherwise the next boost will take the car outwards.'],
  ['Straighten nose of the kart and use EX before jumping.', [
    [10459, 'Go around the streetlight on the left, connect a boost along the inside curb.'],
    [10471, 'Car head starts turning towards the hilltop, press Space for EX, keep holding ↑.'],
    [10507, 'Nitro lights up, use a short drift to correct steering, then connect a boost.'],
    [10583, 'Aim at the white line to the left of the hilltop, release ↑ briefly, press it again and tap Ctrl, charge straight to the hilltop.'],
  ], 'Only about 200 km/h when exiting the sharp turn. While wheels are still on the ground, accelerate and choose jump direction, no need to rush correction in the air.'],
  ['First jump lands on main road', [
    [10606, 'Take off along the white line on the left, aim at the gray road next to the pink pedestrian walkway.'],
    [10699, 'Connect double boost near landing.'],
    [10710, 'Land on the main road, lightly correct to the right, lean towards the yellow line in the middle.'],
  ], 'There’s a short flat section between the two jumps, perfect for adjusting your direction for the second jump. Leave some distance from the left steps; it’ll be easier to cut into the final turn after landing.',
  'Starting from the same spot before the slope, I tried jumping both sides. Even with nitro gained earlier, I lost time entering the final turn.'],
  ['Drift initiation slightly late on the last jump', [
    [10791, 'Fly out along the yellow line, aiming to land on the gray road in the middle of the downhill.'],
    [10855, 'After landing, drive downhill a bit, then press → and Shift to drift right.'],
    [10912, 'Release drift when the nose of the kart points towards the right streetlamp, hugging the curb.'],
  ], 'Drift immediately after landing on the first lap. This lap, let the car move forward a bit more. This makes it easier to turn inside the final turn and prepare for the two boosts before the finish line.',
  'On the last jump, I took the left steps. My speed was higher when descending the steps, but my car’s head wasn’t aligned with the exit, losing time when turning back. Compared to the main road, this run through the steps was 0.128 seconds slower, and descending mid-way was 0.264 seconds slower.'],
  ['Two boosts in the final turn to gain one nitro', [
    [10979, 'Turn hugging the right streetlamp, briefly release ↑, then press for the first boost.'],
    [11040, 'Look at the top right corner. When the last nitro bar lights up, press for the second boost, steering the car towards the exit.'],
  ], 'A mini-boost was used, but nitro might not be available yet. Confirm one nitro bar is lit before exiting the turn to enable the double boost at the finish line.',
  'I tried boosting again after the second boost, then using the last nitro. This delayed nitro usage, and this run was 0.04 seconds slower than two boosts.'],
  ['Last nitro at the finish line', [
    [11103, 'After exiting the right turn and seeing the finish banner, briefly release ↑, then press again to activate Ctrl for the last nitro.'],
    [11219, 'Align the nose of the kart with the finish straight, then press Ctrl for the double boost, holding ↑ to cross the finish line.'],
  ], 'It’s the last lap, no need to save nitro. Wait until the nose of the kart is aligned with the straight, then use the double boost. This final section can be run at full speed.'],
];

export const laps = [first, second].map((lap, n) => {
  const parts = lap.map(([title, cues, why, proof], index) => ({
    title, cues, why, proof, start: cues[0][0],
    lap: n, index, number: n * first.length + index + 1,
  }));
  return parts.map((part, i) => ({ ...part, end: parts[i + 1]?.start ?? lapEnds[n] }));
});
export const sections = laps.flat();
