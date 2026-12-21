/**
 * 前端入口：装配 Vue + Pinia + Router
 */
import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import router from './router'
import './styles/ui.css'

const app = createApp(App)
app.use(createPinia())
app.use(router)
app.mount('#app')
