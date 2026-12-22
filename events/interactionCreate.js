const log = require('../functions/log.js');
const { Events, MessageFlags } = require('discord.js');
const { ALLOWED_CHANNEL_IDS, isAllowedChannel } = require('../functions/allowedChannels.js');

module.exports = {
	name: Events.InteractionCreate,
	async execute(interaction) {
		if (!interaction.isChatInputCommand()) return;

		if (!isAllowedChannel(interaction.channelId, interaction.channel)) {
			const channels = ALLOWED_CHANNEL_IDS.map(id => `<#${id}>`).join(' and ');
			log.info('command', `/${interaction.commandName} by ${interaction.user.username} (${interaction.user.id}) refused: channel not allowed`);
			await interaction.reply({ content: `I only work in ${channels}.`, flags: MessageFlags.Ephemeral });
			return;
		}

		const command = interaction.client.commands.get(interaction.commandName);

		if (!command) {
			log.error('command', `No command matching ${interaction.commandName} was found`);
			return;
		}

		try {
			await log.runCommand(interaction.commandName, interaction.user, () => command.execute(interaction));
		} catch {
			// runCommand has already logged it
			if (interaction.replied || interaction.deferred) {
				await interaction.followUp({ content: 'There was an error while executing this command!', flags: MessageFlags.Ephemeral });
			} else {
				await interaction.reply({ content: 'There was an error while executing this command!', flags: MessageFlags.Ephemeral });
			}
		}
	},
};
