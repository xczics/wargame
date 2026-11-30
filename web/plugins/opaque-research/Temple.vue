<script setup lang="ts">
// The Shuangqing Temple (docs/design/gameplay.md §14.3, ui.md): the heroes' applications with their reviews, to approve
// or turn down; the projects under way (a progress bar each, opened: the application approved); the final reports kept
// here (user 2026-11-30: "邮箱里放通知，双清观里放报告存档，玩家可以选择删除"). What changes comes from the views; the
// sentences, code names and bonus names from the static texts (fetched once), put together here.
import { computed, ref, watchEffect } from 'vue';
import type { OpaqueApplication, OpaqueReport, OpaqueStatus, OpaqueTexts } from '../../../src/shared/api';
import { amount, duration } from '../../../src/shared/format';
import { asText, costVar, literal } from '../../../src/shared/i18n';
import { useGame } from '../../core/game';
import Icon from '../../widgets/Icon.vue';
import Line from '../../widgets/Line.vue';
import Txt from '../../widgets/Txt.vue';
import { formatTime } from '../../core/format';
import Application from './Application.vue';

const props = defineProps<{ view?: string; texts?: string }>();
const game = useGame('opaque-research');
const status = computed(() => game.view('opaque-research.status') as OpaqueStatus | null);
const reports = computed(() => (game.view('opaque-research.reports') as OpaqueReport[] | undefined) ?? []);
const texts = computed(() => game.static<OpaqueTexts>(props.texts ?? 'opaque-research.texts'));
const open = ref<string | null>(null);
const toggle = (key: string) => (open.value = open.value === key ? null : key);
const tierName = (tier: number) => game.t(`tier:${tier}`);

watchEffect(() => {
	for (const p of status.value?.projects ?? []) game.refreshAt(p.endsAt);
});
const full = computed(() => !!status.value && status.value.running >= status.value.max);
const approve = (a: OpaqueApplication) =>
	game.command('opaque-research.approve', { hero: a.hero, season: a.season, version: a.version }, { pending: 'Approving…' });
const reject = (a: OpaqueApplication) =>
	game.command('opaque-research.reject', { hero: a.hero, season: a.season }, { pending: 'Turning down…' });
const remove = (r: OpaqueReport) => game.command('opaque-research.deleteReport', { id: r.id }, { pending: 'Deleting…' });

/** What the report's group gives, before and after: each of its bonuses, steps x its percent a step. */
const changes = (r: OpaqueReport) =>
	(texts.value?.groups[r.group] ?? []).map((p) => ({
		bonus: texts.value?.bonuses[p.bonus] ? game.t(texts.value.bonuses[p.bonus].name) : p.bonus,
		from: +(r.before * p.step).toFixed(2),
		to: +(r.after * p.step).toFixed(2),
	}));
</script>

<template>
	<section class="card temple">
		<h3><Icon icon="taiji" /> {{ game.t('Research applications') }}</h3>
		<p v-if="!status || !status.unlocked" class="muted">{{ game.t('Nothing to approve yet.') }}</p>
		<template v-else>
			<p class="muted">
				{{ game.t('Up to {tier} · projects {n} / {max}', { tier: tierName(status.unlocked), n: status.running, max: status.max }) }}
			</p>
			<p v-if="!status.applications.length" class="muted">{{ game.t('No applications: heroes posted at an institute write them.') }}</p>
			<ul class="list">
				<li v-for="a in status.applications" :key="a.hero">
					<button type="button" class="head" @click="toggle(`app:${a.hero}`)">
						<b>{{ game.t(a.heroName) }}</b>
						<span>{{ tierName(a.tier) }}</span>
						<span
							><Txt :text="asText(costVar(a.cost, game.meta.resources ?? []))" /><template v-if="a.yuanbao">
								· <Icon icon="yuanbao" />{{ a.yuanbao }}</template
							></span
						>
						<span><Icon icon="hourglass" />{{ duration(a.seconds) }}</span>
						<span>{{ game.t('Rate {rate}', { rate: `${Math.round(a.rate * 100)}%` }) }}</span>
					</button>
					<div v-if="open === `app:${a.hero}` && texts" class="body">
						<Application :application="a" :texts="texts" />
						<div class="actions">
							<button type="button" :disabled="full" @click="approve(a)">{{ game.t('Approve') }}</button>
							<button type="button" class="secondary" @click="reject(a)">{{ game.t('Turn down') }}</button>
							<span v-if="full" class="muted">{{ game.t('As many projects as the temple allows are under way.') }}</span>
						</div>
					</div>
				</li>
			</ul>
			<template v-if="status.projects.length">
				<h4>{{ game.t('Under way') }}</h4>
				<ul class="list">
					<li v-for="p in status.projects" :key="p.id">
						<button type="button" class="head" @click="toggle(`project:${p.id}`)">
							<b>{{ game.t(p.heroName) }}</b>
							<span>{{ tierName(p.tier) }}</span>
						</button>
						<Line :line="{ text: literal(game.t('ends {at}', { at: formatTime(p.endsAt) })), startedAt: p.startedAt, endsAt: p.endsAt }" />
						<div v-if="open === `project:${p.id}` && texts" class="body">
							<Application v-if="p.application" :application="p.application" :texts="texts" />
							<p v-else class="muted">{{ game.t('Approved before applications were kept: nothing to show.') }}</p>
						</div>
					</li>
				</ul>
			</template>
		</template>
		<template v-if="reports.length">
			<h4>{{ game.t('Final reports') }}</h4>
			<ul class="list">
				<li v-for="r in reports" :key="r.id">
					<button type="button" class="head" @click="toggle(`report:${r.id}`)">
						<b>{{ game.t(r.heroName) }}</b>
						<span>{{ tierName(r.tier) }}</span>
						<span :class="r.after > r.before ? 'good' : 'muted'">{{
							game.t(r.after > r.before ? 'Breakthrough' : 'No breakthrough')
						}}</span>
						<span v-if="r.elsewhere" class="good">{{ game.t('and more besides') }}</span>
						<span class="muted">{{ game.t('ended {at}', { at: formatTime(r.endedAt) }) }}</span>
					</button>
					<div v-if="open === `report:${r.id}` && texts" class="body">
						<p v-for="c in changes(r)" :key="c.bonus">
							{{
								r.after > r.before
									? game.t('{bonus}: +{from}% → +{to}%', { bonus: c.bonus, from: c.from, to: c.to })
									: game.t('{bonus}: no change (+{to}%)', { bonus: c.bonus, to: c.to })
							}}
						</p>
						<p v-if="r.elsewhere">{{ game.t('and more besides') }}</p>
						<p class="muted">
							{{
								game.t(r.promise ? 'Promised a breakthrough · review rate {rate}' : 'No breakthrough promised · review rate {rate}', {
									rate: `${Math.round(r.rate * 100)}%`,
								})
							}}
							·
							{{ r.offset ? game.t('Landed {n} off its aim', { n: Math.abs(r.offset) }) : game.t('Landed on its aim') }}
						</p>
						<p class="muted">
							{{
								game.t('{points} research points · {hero} gained {exp} experience', {
									points: amount(r.points, 1),
									hero: game.t(r.heroName),
									exp: r.exp,
								})
							}}
						</p>
						<p class="muted">{{ game.t('Approved {from}, ended {to}', { from: formatTime(r.startedAt), to: formatTime(r.endedAt) }) }}</p>
						<template v-if="r.application">
							<h4>{{ game.t('The application') }}</h4>
							<Application :application="r.application" :texts="texts" />
						</template>
						<div class="actions">
							<button type="button" class="secondary" @click="remove(r)">{{ game.t('Delete') }}</button>
						</div>
					</div>
				</li>
			</ul>
		</template>
	</section>
</template>

<style scoped>
.temple {
	display: grid;
	gap: 8px;
}

.list {
	list-style: none;
	margin: 0;
	padding: 0;
	display: grid;
	gap: 6px;
}

.head {
	display: flex;
	flex-wrap: wrap;
	gap: 4px 12px;
	width: 100%;
	text-align: left;
	background: var(--surface-2);
	color: var(--text);
	border: 1px solid var(--border);
	border-radius: var(--radius);
	padding: 6px 10px;
}

.body {
	padding: 6px 10px;
	border-left: 3px solid var(--border);
}

.body p {
	margin: 2px 0;
}

.good {
	color: var(--info);
}

.actions {
	display: flex;
	gap: 8px;
	align-items: center;
	margin-top: 8px;
}
</style>
