<script setup lang="ts">
// Opaque research's bonuses on the research page, a block of their own above the tree (the projects under way are
// under the research queue: Projects.vue; user 2026-11-30: "效果再科技页另找地方放"): what each group gives now (its bonuses, each its percent a step x the
// thresholds the group has passed); the hidden values stay hidden. The layout comes from the static texts (the GM's
// rule), the thresholds passed from the player's view.
import { computed } from 'vue';
import type { OpaqueStatus, OpaqueTexts } from '../../../src/shared/api';
import { signed } from '../../../src/shared/format';
import { useGame } from '../../core/game';
import { bonusTotals } from './bonuses';
import Icon from '../../widgets/Icon.vue';

const props = defineProps<{ view?: string; texts?: string }>();
const game = useGame('opaque-research');
const status = computed(() => game.view('opaque-research.status') as OpaqueStatus | null);
const texts = computed(() => game.static<OpaqueTexts>(props.texts ?? 'opaque-research.texts'));
// What the player has, each bonus once (wherever the GM put it, in however many groups: user 2026-10-19, "只显示总效果，
// 不显示分组（和GM的设置解偶）。只显示已获得的效果"). Decreases are factors 1 / (1 + total): shown as what they take off.
const rows = computed(() => {
	return [...bonusTotals(status.value, texts.value)].flatMap(([bonus, percent]) => {
		const def = texts.value?.bonuses[bonus];
		if (!def || percent <= 0) return [];
		const shown = def.direction === 'decrease' ? -(1 - 1 / (1 + percent / 100)) * 100 : percent;
		return [{ bonus, name: game.t(def.name), value: signed(shown, true, 1) }];
	});
});
</script>

<template>
	<section v-if="rows.length" class="card">
		<h3><Icon icon="taiji" /> {{ game.t('Opaque research bonuses') }}</h3>
		<table>
			<tbody>
				<tr v-for="r in rows" :key="r.bonus">
					<td>{{ r.name }}</td>
					<td class="num">{{ r.value }}</td>
				</tr>
			</tbody>
		</table>
	</section>
</template>

<style scoped>
table {
	width: 100%;
	border-collapse: collapse;
}

td {
	padding: 2px 4px;
	vertical-align: top;
}

.num {
	text-align: right;
}
</style>
